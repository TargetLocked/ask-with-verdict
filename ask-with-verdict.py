#!/usr/bin/env python3
"""The hook behind each ask-with-verdict rule: asks about a tool call that matches.

    ask-with-verdict.py 'Bash(git push *)'
    ask-with-verdict.py Bash dangerouslyDisableSandbox true

With one argument it always asks, because Claude Code has matched the call already. With a
tool, a parameter and a JSON value, it asks only if the call on stdin has that value.

build.py copies this file next to settings.json, so the rules work without the plugin.
"""
import json
import sys

TAG = "ask-with-verdict: "  # hooks/register.tsx looks for this


def has_value(param, value):
    try:
        actual = json.load(sys.stdin.buffer)["tool_input"].get(param)
        expected = json.loads(value)
    except Exception:
        return True  # a broken check asks, so it never lets a call through
    return type(actual) is type(expected) and actual == expected


def main(args):
    label = args[0]
    if len(args) == 3:
        tool, param, value = args
        if not has_value(param, value):
            return
        # Text is shown without its quotes.
        label = f"{tool}({param}: {json.loads(value) if value.startswith('"') else value})"
    out = {
        "hookEventName": "PreToolUse",
        "permissionDecision": "ask",
        "permissionDecisionReason": TAG + label,
    }
    print(json.dumps({"hookSpecificOutput": out}))


if __name__ == "__main__":
    main(sys.argv[1:])
