"""Google's own Colab service (colaboratory.googleapis.com/mcp), asked with the sign-in of the
Colab CLI: a second way to a runtime when the usual one finds none.

  official.py check <project>
  official.py start <project> <hardware> <name> <runtime id> <request id> <playground account>
  official.py stop  <project> <runtime id>

<project> is a Google Cloud project of the user in which the Colab API is enabled. A runtime that
was started is written into the session file of Colab Playground under <name>, so that the app and
everything built on it work with it like with one of its own.

The last line is OFFICIAL={"ok": ...}; no token, address or account name is ever printed.
"""
import json
import os
import re
import sys
import time

import requests.adapters
from urllib3.util.retry import Retry

_init = requests.adapters.HTTPAdapter.__init__


def _patient(self, *args, **kwargs):
    # The local proxy drops connections now and then; retry connection setup only.
    kwargs["max_retries"] = Retry(total=5, connect=5, read=0, status=0, backoff_factor=1.0)
    _init(self, *args, **kwargs)


requests.adapters.HTTPAdapter.__init__ = _patient

from colab_cli.auth import get_credentials  # noqa: E402
from colab_cli.common import state  # noqa: E402
from colab_cli.state import SessionState, StateStore  # noqa: E402

URL = "https://colaboratory.googleapis.com/mcp"
START_SECONDS = 150


class Refused(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def why(text):
    """What a refusal means, from the words of the service."""
    for code, pattern in (
        ("no_capacity", r"Precondition check failed|FAILED_PRECONDITION"),
        ("api_disabled", r"has not been used in project|SERVICE_DISABLED|it is disabled"),
        ("project", r"quota project|USER_PROJECT_DENIED|does not have (?:permission|required)|Project .* not found"),
        ("rate_limited", r"RESOURCE_EXHAUSTED|rate limit|Quota exceeded"),
        ("still_creating", r"DEADLINE_EXCEEDED|Deadline exceeded"),
        ("exists", r"ALREADY_EXISTS|already exists"),
        ("not_found", r"NOT_FOUND|not found"),
    ):
        if re.search(pattern, text, re.I):
            return code
    return "failed"


def hidden(text):
    return re.sub(r"https?://\S+|[\w.%+-]+@[\w.-]+", "...", text)[:200]


def ask(project, tool, args, timeout=60):
    creds = get_credentials(state.client_oauth_config, provider=state.auth_provider)
    r = creds.request("POST", URL, timeout=timeout, headers={"accept": "application/json, text/event-stream", "x-goog-user-project": project},
                      json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args}})
    try:
        body = r.json()
    except ValueError:
        raise Refused(why(r.text), f"HTTP {r.status_code}")
    result = body.get("result") or {}
    if r.status_code != 200 or "error" in body or result.get("isError"):
        said = " ".join(c.get("text", "") for c in result.get("content", [])) or json.dumps(body.get("error") or body)
        raise Refused(why(said), hidden(said))
    return result.get("structuredContent") or {}


def drop(project, runtime_id):
    ask(project, "delete_runtime", {"name": f"runtimes/{runtime_id}", "allowMissing": True})


def start(project, hardware, name, runtime_id, request_id, account):
    path = os.path.expanduser(f"~/.local/share/colab-playground/accounts/{account}/sessions.json")
    if not re.fullmatch(r"\w{1,40}", account) or not os.path.exists(path):
        raise Refused("no_playground", "Colab Playground has no session file for that account")
    kind = "VARIANT_CPU" if hardware == "CPU" else "VARIANT_TPU" if re.match(r"V\d", hardware) else "VARIANT_GPU"
    args = {"requestId": request_id, "runtimeId": runtime_id, "runtime": {"runtimeSpec": {
        "accelerator": "NONE" if hardware == "CPU" else hardware, "shape": "SHAPE_STANDARD", "variant": kind}}}
    until = time.time() + START_SECONDS
    while True:
        try:
            made = ask(project, "create_runtime", args, timeout=max(20, until - time.time()))
            break
        except Refused as e:
            # The same request again waits for the one under way.
            if e.code != "still_creating" or time.time() > until:
                raise
    try:
        address = made["connectionInfo"]["url"]
        for _ in range(6):
            mine = [a for a in state.client._list_assignments_tunnel() if a.endpoint and a.endpoint in address]
            if mine:
                break
            time.sleep(3)
        else:
            raise Refused("not_listed", "the new runtime is not among the account's")
        a, i = mine[0], mine[0].runtime_proxy_info
        StateStore(path).add(SessionState(
            name=name, token=i.token, url=i.url, endpoint=a.endpoint, token_expires_at=i.expires_at(),
            variant=a.variant.name, accelerator=a.accelerator.value, machine_shape=a.machine_shape.name))
        state.history.log_event(name, "session_created", {"endpoint": a.endpoint, "variant": a.variant.name, "accelerator": a.accelerator.value, "machine_shape": a.machine_shape.name})
        return {"endpoint": a.endpoint}
    except BaseException:
        # Nobody could find it again under its name: it would only cost.
        drop(project, runtime_id)
        raise


def main():
    what, project, *rest = sys.argv[1:]
    if what == "check":
        specs = ask(project, "list_runtime_specs", {}).get("runtimeSpecs", [])
        return {"hardware": sorted({"CPU" if s["key"]["accelerator"] == "NONE" else s["key"]["accelerator"] for s in specs if s.get("eligible")})}
    if what == "start":
        return start(project, *rest)
    if what == "stop":
        drop(project, *rest)
        return {}
    raise Refused("usage", "check, start or stop")


if __name__ == "__main__":
    try:
        answer = {"ok": True, **main()}
    except Refused as e:
        answer = {"ok": False, "code": e.code, "message": str(e)}
    except Exception as e:  # a network that is away, a sign-in that ran out
        answer = {"ok": False, "code": "failed", "message": hidden(f"{type(e).__name__}: {e}")}
    print("OFFICIAL=" + json.dumps(answer), flush=True)
    sys.exit(0 if answer["ok"] else 1)
