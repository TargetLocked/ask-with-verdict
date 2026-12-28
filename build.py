#!/usr/bin/env python3
"""List, add or remove ask-with-verdict rules. The /ask-with-verdict pane runs this for you.

    build.py list
    build.py add '"Bash(git push *)"'
    build.py add '{"tool": "Bash", "param": "dangerouslyDisableSandbox", "value": true}'
    build.py remove '"Bash(git push *)"'
    build.py refresh

A rule is JSON: a tool name, a tool name with a pattern, or one parameter and its value.
Each command prints the rules now in force, as a JSON array. `refresh` updates the script that
the hooks run; the plugin does that at the start of each session.

The rules live only as hooks in ~/.claude/settings.json (or in CLAUDE_CONFIG_DIR, when it
is set). They run a copy of ask-with-verdict.py that this script keeps next to that file.
Hooks this script didn't write are left alone.
"""
import json
import os
import re
import shlex
import sys
import tempfile
from pathlib import Path

CONFIG = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
SETTINGS = CONFIG / "settings.json"
SOURCE = Path(__file__).with_name("ask-with-verdict.py")
# What the hooks run. A copy, because the plugin's own folder changes with every update.
# `refresh` replaces it under hooks that stay as they are, so it must accept their arguments.
SCRIPT = CONFIG.absolute() / SOURCE.name

# A hook's `if` matches patterns for these tools only. For any other tool it silently never
# matches, whatever permission rules allow.
PATTERN_TOOLS = ("Bash", "Edit", "Monitor", "Read", "Write")


def check(rule):
    """Exit with a message unless the rule is one that can match."""
    if isinstance(rule, str):
        match = re.fullmatch(r"([^()\s]+)(?:\((.+)\))?", rule, re.DOTALL)
        if not match:
            sys.exit(f"Not a rule: {rule}")
        tool, pattern = match.groups()
        if pattern and tool not in PATTERN_TOOLS:
            sys.exit(f"Patterns only work for {', '.join(PATTERN_TOOLS)}. Use a parameter instead.")
        # This form is for parameters, which `if` doesn't match either.
        if pattern and re.match(r"\w+:(?!\*$)", pattern):
            sys.exit(f"{pattern} looks like a parameter and its value. Add it as a parameter.")
    elif isinstance(rule, dict) and set(rule) == {"tool", "param", "value"}:
        tool, param = rule["tool"], rule["param"]
        if not isinstance(tool, str) or not re.fullmatch(r"[^()\s]+", tool):
            sys.exit(f"Not a tool name: {tool}")
        if not isinstance(param, str) or not param:
            sys.exit("A parameter needs a name.")
        if not isinstance(rule["value"], (str, int, float, bool)):
            sys.exit("A value must be text, a number, true or false.")
    else:
        sys.exit(f"Not a rule: {json.dumps(rule)}")
    if tool == "AskUserQuestion":
        sys.exit("The plugin asks you through AskUserQuestion, so it can't ask about it too.")


def to_group(rule):
    if isinstance(rule, str):
        tool, _, pattern = rule.partition("(")
        args = [rule]
    else:
        # `if` does not match parameters, so the script compares the one field.
        tool, pattern = rule["tool"], ""
        args = [tool, rule["param"], json.dumps(rule["value"])]
    is_default = SCRIPT.parent == Path.home() / ".claude"
    script = f"~/.claude/{SCRIPT.name}" if is_default else shlex.quote(str(SCRIPT))
    # Exit code 2 blocks the call. Any other failure, such as no python3, would let it through.
    hook = {"type": "command", "command": f"python3 -I {script} {shlex.join(args)} || exit 2"}
    if pattern:
        hook["if"] = rule  # Claude Code matches the pattern itself
    return {"matcher": tool, "hooks": [hook]}


def is_old(hook):
    """Whether version 0.1.1 or earlier wrote this hook, with the whole script inline."""
    return '"permissionDecisionReason": "ask-with-verdict: ' in hook.get("command", "")


def is_ours(hook):
    command = hook.get("command", "")
    return is_old(hook) or command.startswith("python3 -I ") and SCRIPT.name in command


def to_rule(group, hook):
    """The rule that to_group made this hook from."""
    argv = shlex.split(hook["command"])
    if is_old(hook):
        if argv[0] == "printf":
            return hook.get("if", group["matcher"])
        return {"tool": group["matcher"], "param": argv[4], "value": json.loads(argv[5])}
    if argv[-3:] != ["||", "exit", "2"]:
        raise ValueError
    args = argv[3:-3]
    if len(args) == 1:
        return args[0]
    tool, param, value = args
    return {"tool": tool, "param": param, "value": json.loads(value)}


def load():
    if not SETTINGS.exists():
        return {}
    try:
        settings = json.loads(SETTINGS.read_text(encoding="utf-8"))
    except ValueError as error:
        sys.exit(f"{SETTINGS} is not valid JSON, so nothing was changed: {error}")
    if not isinstance(settings, dict):
        sys.exit(f"{SETTINGS} is not a JSON object, so nothing was changed.")
    return settings


def split(settings):
    """The rules in these settings, and the PreToolUse groups without them."""
    rules, others = [], []
    for group in settings.get("hooks", {}).get("PreToolUse", []):
        hooks = group.get("hooks", [])
        rest = [hook for hook in hooks if not is_ours(hook)]
        try:
            rules += [to_rule(group, hook) for hook in hooks if is_ours(hook)]
        except (KeyError, IndexError, ValueError):
            sys.exit(f"An ask-with-verdict hook in {SETTINGS} was edited by hand. Delete it first.")
        if len(rest) == len(hooks):
            others.append(group)
        elif rest:
            others.append({**group, "hooks": rest})
    return rules, others


def save(settings, rules, others):
    hooks = settings.setdefault("hooks", {})
    hooks["PreToolUse"] = others + [to_group(rule) for rule in rules]
    if not hooks["PreToolUse"]:
        del hooks["PreToolUse"]
    if not hooks:
        del settings["hooks"]

    # The script goes first and leaves last, so a hook never points at a missing file.
    if rules:
        write(SCRIPT, SOURCE.read_text(encoding="utf-8"))
    write(SETTINGS, json.dumps(settings, indent=2, ensure_ascii=False) + "\n")
    if not rules:
        SCRIPT.unlink(missing_ok=True)


def refresh(settings):
    """Bring the script up to date, or put it back, if any hook runs it."""
    groups = settings.get("hooks", {}).get("PreToolUse", [])
    hooks = [hook for group in groups for hook in group.get("hooks", [])]
    if not any(is_ours(hook) and not is_old(hook) for hook in hooks):
        return
    text = SOURCE.read_text(encoding="utf-8")
    if not SCRIPT.exists() or SCRIPT.read_text(encoding="utf-8") != text:
        write(SCRIPT, text)


def write(path, text):
    """Replace the file in one step, keeping its permissions and any symlink to it."""
    path = path.resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp = tempfile.mkstemp(dir=path.parent, prefix=path.name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            file.write(text)
        os.chmod(temp, path.stat().st_mode & 0o777 if path.exists() else 0o600)
        os.replace(temp, path)
    except BaseException:
        os.unlink(temp)
        raise


def main(args):
    sizes = {"list": 1, "refresh": 1, "add": 2, "remove": 2}
    if not args or sizes.get(args[0]) != len(args):
        sys.exit(__doc__.strip())
    settings = load()
    rules, others = split(settings)
    if args[0] == "refresh":
        refresh(settings)
    elif args[0] != "list":
        try:
            rule = json.loads(args[1])
        except ValueError:
            sys.exit(f"Not JSON: {args[1]}")
        # Compared as JSON text, because 1 == True in Python.
        is_new = json.dumps(rule) not in map(json.dumps, rules)
        if args[0] == "add" and is_new:
            check(rule)
            rules.append(rule)
            save(settings, rules, others)
        elif args[0] == "remove" and not is_new:
            rules = [r for r in rules if json.dumps(r) != json.dumps(rule)]
            save(settings, rules, others)
    print(json.dumps(rules))


if __name__ == "__main__":
    main(sys.argv[1:])
