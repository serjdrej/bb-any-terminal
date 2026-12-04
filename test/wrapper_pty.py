"""Runs the POSIX launcher in a real pty and prints one JSON line per scenario.

Usage: python3 wrapper_pty.py <launcher-script-file> <shell>
"""
import json
import os
import pty
import re
import select
import sys
import tempfile
import time

NONCE = "testnonce"
OSC_RE = re.compile(r"\x1b\]777;[^\x07]*\x07")


def run(launcher, shell, cmd, typed="", interrupt_after=None, timeout=8.0, rc_extra=""):
    home = tempfile.mkdtemp()
    if shell.endswith("zsh"):
        open(os.path.join(home, ".zshrc"), "w").write("alias hello='echo rc-loaded'\n" + rc_extra)
    elif shell.endswith("bash"):
        open(os.path.join(home, ".bashrc"), "w").write("alias hello='echo rc-loaded'\n" + rc_extra)
        open(os.path.join(home, ".bash_profile"), "w").write(". ~/.bashrc\n")
    pid, fd = pty.fork()
    if pid == 0:
        os.environ.clear()
        os.environ.update(PATH="/usr/bin:/bin", HOME=home, SHELL=shell, TERM="xterm", TMPDIR="/tmp")
        os.execv("/bin/sh", ["/bin/sh", "-c", launcher, "inline-terminal", cmd, NONCE])
    out = b""
    start = time.time()
    interrupted = typed_sent = False
    while time.time() - start < timeout:
        ready, _, _ = select.select([fd], [], [], 0.1)
        if ready:
            try:
                data = os.read(fd, 65536)
            except OSError:
                break
            if not data:
                break
            out += data
        elapsed = time.time() - start
        if interrupt_after is not None and not interrupted and elapsed > interrupt_after:
            os.write(fd, b"\x03")
            interrupted = True
        marker_seen = f"{NONCE};exit;".encode() in out
        settle = interrupted and elapsed > interrupt_after + 1.5
        if typed and not typed_sent and (marker_seen or settle):
            time.sleep(0.5)
            os.write(fd, typed.encode())
            typed_sent = True
    try:
        os.kill(pid, 9)
    except OSError:
        pass
    text = out.decode(errors="replace")
    match = re.search(NONCE + r";exit;(-?\d+)", text)
    return (int(match.group(1)) if match else None), text


def printed(text, word):
    clean = OSC_RE.sub("", text)
    return word in clean.replace("echo " + word, "")


launcher = open(sys.argv[1]).read()
shell = sys.argv[2]

is_sh = shell.endswith("/sh")
state_cmd = "FOO=persist; cd /tmp" if is_sh else "hello; FOO=persist; cd /tmp"
code, text = run(launcher, shell, state_cmd, "echo AFTER:$FOO:$PWD\nexit\n")
print(json.dumps({
    "case": "state",
    "code": code,
    "rc": True if is_sh else ("rc-loaded" in text),
    "kept": "AFTER:persist:/tmp" in text,
}))

code, _ = run(launcher, shell, "exit 4")
print(json.dumps({"case": "exit", "code": code}))

code, text = run(launcher, shell, "return 5; echo AFTER_RET", "echo ALIVE_RET\nexit\n")
print(json.dumps({
    "case": "return",
    "code": code,
    "alive": printed(text, "ALIVE_RET"),
    "after_ret": printed(text, "AFTER_RET"),
}))

code, text = run(launcher, shell, "env | grep INLINE_TERMINAL || echo NO_LEAK", "exit\n")
clean_env = OSC_RE.sub("", text)
print(json.dumps({
    "case": "env_isolation",
    "code": code,
    "leaked": (NONCE in clean_env) or ("INLINE_TERMINAL_NONCE=" in clean_env),
    "no_leak": printed(text, "NO_LEAK"),
}))

# #4a: `set -eu` must not fail on unbound ZSH_VERSION/BASH_VERSION/__it_done and must keep shell alive
code, text = run(launcher, shell, "set -eu; echo SET_U_OK", "echo ALIVE_SETU\nexit\n")
print(json.dumps({
    "case": "set_u",
    "code": code,
    "ok": printed(text, "SET_U_OK"),
    "alive": printed(text, "ALIVE_SETU"),
    "unbound": "unbound variable" in text.lower() or "parameter not set" in text.lower(),
}))

# #4c: User command setting its own EXIT trap must not be clobbered by __it_finish
code, text = run(launcher, shell, "trap 'echo CMD_EXIT_TRAP' EXIT; echo TRAP_CMD_BODY", "exit\n")
print(json.dumps({
    "case": "cmd_trap_kept",
    "code": code,
    "fired": printed(text, "CMD_EXIT_TRAP"),
}))

if not is_sh:
    # #4b: Multiline USR1 trap containing `return 0` + user EXIT trap in rc must restore cleanly without eval error
    rc_traps = (
        "trap 'if true; then\n"
        "  return 0\n"
        "fi' USR1\n"
        "trap 'echo USER_EXIT_TRAP' EXIT\n"
    )
    code, text = run(
        launcher,
        shell,
        "echo TRAP_BODY",
        "exit\n",
        rc_extra=rc_traps,
    )
    print(json.dumps({
        "case": "trap_restore",
        "code": code,
        "restored": printed(text, "USER_EXIT_TRAP"),
        "syntax_error": ("unexpected eof" in text.lower()) or ("syntax error" in text.lower()),
    }))

code, text = run(launcher, shell, "sleep 5; echo NEXT", "echo ALIVE\nexit\n", interrupt_after=1.5)
print(json.dumps({"case": "interrupt", "code": code, "alive": printed(text, "ALIVE"), "next": printed(text, "NEXT")}))
