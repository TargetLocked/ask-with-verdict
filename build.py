#!/usr/bin/env python3
"""List, add or remove ask-with-verdict rules. The /ask-with-verdict pane runs this for you.

    build.py list
    build.py add '"Bash(git push *)"'
    build.py add '{"tool": "Bash", "param": "dangerouslyDisableSandbox", "value": true}'
    build.py remove '"Bash(git push *)"'

A rule is JSON: a tool name, a tool name with a pattern, or one parameter and its value.
Each command prints the rules now in force, as a JSON array.

The rules live only as hooks in ~/.claude/settings.json (or in CLAUDE_CONFIG_DIR, when it
is set). Hooks this script didn't write are left alone.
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
TAG = "ask-with-verdict: "  # hooks/register.tsx looks for this too

# A hook's `if` matches patterns for these tools only. For any other tool it silently never
# matches, whatever permission rules allow.
PATTERN_TOOLS = ("Bash", "Edit", "Monitor", "Read", "Write")

# Exit 0 if the tool call on stdin has the given parameter value, 3 if it does not.
PARAM_CHECK = (
    "import json,sys; v=json.loads(sys.argv[2]); "
    'a=json.load(sys.stdin)["tool_input"].get(sys.argv[1]); '
    "sys.exit(0 if type(a) is type(v) and a==v else 3)"
)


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


def ask(label):
    out = {
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "ask",
            "permissionDecisionReason": TAG + label,
        }
    }
    return "printf '%s' " + shlex.quote(json.dumps(out))


def to_group(rule):
    if isinstance(rule, str):
        tool, _, pattern = rule.partition("(")
        hook = {"type": "command", "command": ask(rule)}
        if pattern:
            hook["if"] = rule  # Claude Code matches the pattern itself
        return {"matcher": tool, "hooks": [hook]}
    tool, param, value = rule["tool"], rule["param"], rule["value"]
    label = f"{tool}({param}:{value if isinstance(value, str) else json.dumps(value)})"
    # `if` does not match parameters, so compare the one field. Exit 3 means "no match";
    # any other failure asks, so a broken check never lets a call through.
    argv = ["python3", "-I", "-c", PARAM_CHECK, param, json.dumps(value)]
    command = f"{shlex.join(argv)} ; [ $? -eq 3 ] || {ask(label)}"
    return {"matcher": tool, "hooks": [{"type": "command", "command": command}]}


def to_rule(group, hook):
    """The rule that to_group made this hook from."""
    if hook["command"].startswith("printf "):
        return hook.get("if", group["matcher"])
    argv = shlex.split(hook["command"])
    return {"tool": group["matcher"], "param": argv[4], "value": json.loads(argv[5])}


def is_ours(hook):
    return f'"permissionDecisionReason": "{TAG}' in hook.get("command", "")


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

    # Replace the file in one step, keeping its permissions and any symlink to it.
    path = SETTINGS.resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temp = tempfile.mkstemp(dir=path.parent, prefix=path.name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            file.write(json.dumps(settings, indent=2, ensure_ascii=False) + "\n")
        os.chmod(temp, path.stat().st_mode & 0o777 if path.exists() else 0o600)
        os.replace(temp, path)
    except BaseException:
        os.unlink(temp)
        raise


def main(args):
    if args != ["list"] and not (len(args) == 2 and args[0] in ("add", "remove")):
        sys.exit(__doc__.strip())
    settings = load()
    rules, others = split(settings)
    if args[0] != "list":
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
