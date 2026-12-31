#!/usr/bin/env python3
"""Golden probe for a model gateway (Track 3-B: external OSS conversion engine
or any OpenAI/Anthropic/Gemini-compatible gateway).

Checks, per protocol face, the things a protocol-converting gateway most
often gets wrong:

* streaming SSE framing and event order (Anthropic named events,
  Responses event stream, Gemini per-frame JSON);
* the first event / stream carries non-zero input token usage, and the final
  usage is present (Anthropic message_start/message_delta, Responses
  response.completed, Gemini usageMetadata);
* a forced tool call streams well-formed JSON arguments;
* the protocol's native error envelope on a bad request;
* Anthropic count_tokens answers 200 (with input_tokens) or 404 (acceptable:
  Claude Code estimates locally).

Usage (the API key is only ever sent in headers, never printed):

  python3 rust/scripts/model-gateway-probe.py \
      --base-url http://127.0.0.1:8080 \
      --api-key "$KEY" \
      --anthropic-model my-claude-alias \
      --responses-model my-gpt-alias \
      --gemini-model my-gemini-alias

Run only one face with --only anthropic|responses|gemini. Exit code 0 only
when every requested check passed. Standard library only.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request

TIMEOUT = 120


def http_post(url: str, headers: dict[str, str], body: dict, timeout: int) -> tuple[int, dict[str, str], str]:
    data = json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, raw
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", "replace")
        return err.code, {k.lower(): v for k, v in err.headers.items()}, raw


def sse_events(raw: str) -> list[tuple[str | None, str]]:
    """Parse an SSE body into (event name, data) pairs; [DONE] becomes data."""
    events: list[tuple[str | None, str]] = []
    name: str | None = None
    data_lines: list[str] = []
    for line in raw.splitlines():
        if line == "":
            if data_lines:
                events.append((name, "\n".join(data_lines)))
            name = None
            data_lines = []
            continue
        if line.startswith("event:"):
            name = line[len("event:"):].strip()
        elif line.startswith("data:"):
            data_lines.append(line[len("data:"):].strip())
    if data_lines:
        events.append((name, "\n".join(data_lines)))
    return events


class Result:
    def __init__(self, face: str):
        self.face = face
        self.items: list[tuple[str, bool, str]] = []

    def check(self, name: str, ok: bool, detail: str = "") -> bool:
        self.items.append((name, bool(ok), detail))
        return bool(ok)

    def skip(self, name: str, detail: str) -> None:
        self.items.append((name, True, f"SKIP: {detail}"))

    def ok(self) -> bool:
        return all(passed for _, passed, _ in self.items)

    def print(self) -> None:
        print(f"== {self.face} ==")
        for name, passed, detail in self.items:
            mark = "PASS" if passed else "FAIL"
            suffix = f"  ({detail})" if detail and not passed else (f"  {detail}" if detail else "")
            print(f"  [{mark}] {name}{suffix}")


def probe_anthropic(base: str, key: str, model: str, timeout: int) -> Result:
    result = Result(f"anthropic ({model})")
    url = f"{base.rstrip('/')}/v1/messages?beta=true"
    headers = {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "accept": "text/event-stream",
    }
    status, resp_headers, raw = http_post(
        url,
        headers,
        {
            "model": model,
            "max_tokens": 1024,
            "stream": True,
            "messages": [{"role": "user", "content": "Reply with exactly: PONG"}],
        },
        timeout,
    )
    result.check("stream request 200", status == 200, f"status={status} body={raw[:200]}")
    if status == 200:
        result.check(
            "content-type is event-stream",
            "text/event-stream" in resp_headers.get("content-type", ""),
            resp_headers.get("content-type", ""),
        )
        events = sse_events(raw)
        names = [name for name, _ in events]
        parsed = []
        for name, data in events:
            if data == "[DONE]":
                continue
            try:
                parsed.append((name, json.loads(data)))
            except json.JSONDecodeError:
                result.check("every data frame is JSON", False, f"bad JSON: {data[:120]}")
        types = [e.get("type") if isinstance(e, dict) else None for _, e in parsed]
        result.check("starts with message_start", "message_start" in types[:3], str(types[:5]))
        result.check("has content_block_delta", "content_block_delta" in types, str(types[:10]))
        result.check("ends with message_stop", "message_stop" in types[-4:], str(types[-5:]))
        first_usage = None
        final_usage = {}
        for event_type, event in zip(types, [e for _, e in parsed]):
            usage = None
            if event_type == "message_start":
                usage = event.get("message", {}).get("usage")
            elif event_type == "message_delta":
                usage = event.get("usage")
            if isinstance(usage, dict):
                if event_type == "message_start" or first_usage is None:
                    first_usage = dict(usage)
                final_usage.update({k: v for k, v in usage.items() if v is not None})
        result.check(
            "message_start carries non-zero input tokens",
            bool(first_usage) and (first_usage.get("input_tokens") or 0) > 0,
            f"first={first_usage}",
        )
        result.check(
            "message_delta carries output tokens",
            (final_usage.get("output_tokens") or 0) > 0,
            f"final={final_usage}",
        )
        text = "".join(
            e.get("delta", {}).get("text", "")
            for t, e in zip(types, [e for _, e in parsed])
            if t == "content_block_delta"
        )
        result.check("visible text answer present", "PONG" in text, f"text={text[:120]!r}")
        stop = [e.get("delta", {}).get("stop_reason") for t, e in zip(types, [e for _, e in parsed]) if t == "message_delta"]
        result.check("stop_reason end_turn", any(s == "end_turn" for s in stop), str(stop))
        result.check("no upstream host/url in answer", "projects/" not in raw and "aiplatform" not in raw, "leaks upstream details")

    # Forced tool call streaming.
    tool_status, _, tool_raw = http_post(
        url,
        headers,
        {
            "model": model,
            "max_tokens": 1024,
            "stream": True,
            "tools": [{
                "name": "get_weather",
                "description": "Get the weather of a city",
                "input_schema": {
                    "type": "object",
                    "properties": {"city": {"type": "string"}},
                    "required": ["city"],
                },
            }],
            "tool_choice": {"type": "tool", "name": "get_weather"},
            "messages": [{"role": "user", "content": "Weather in Paris?"}],
        },
        timeout,
    )
    result.check("tool call request 200", tool_status == 200, f"status={tool_status} body={tool_raw[:200]}")
    if tool_status == 200:
        t_events = sse_events(tool_raw)
        t_parsed = []
        for _, data in t_events:
            if data == "[DONE]":
                continue
            try:
                t_parsed.append(json.loads(data))
            except json.JSONDecodeError:
                pass
        t_types = [e.get("type") for e in t_parsed if isinstance(e, dict)]
        result.check("tool_use block started", "content_block_start" in t_types, str(t_types[:10]))
        tool_start = None
        for event in t_parsed:
            if event.get("type") == "content_block_start" and event.get("content_block", {}).get("type") == "tool_use":
                tool_start = event["content_block"]
                break
        result.check("tool_use block named get_weather", bool(tool_start) and tool_start.get("name") == "get_weather", str(tool_start))
        args_text = "".join(
            e.get("delta", {}).get("partial_json", "")
            for e in t_parsed
            if e.get("type") == "content_block_delta" and e.get("delta", {}).get("type") == "input_json_delta"
        )
        if not args_text and tool_start is not None:
            args_text = json.dumps(tool_start.get("input", {}))
        try:
            args = json.loads(args_text) if args_text else {}
        except json.JSONDecodeError:
            args = None
        result.check("tool_use arguments are valid JSON", isinstance(args, dict), f"args={args_text[:120]!r}")

    # count_tokens: 200 with input_tokens, or 404 (Claude Code estimates locally).
    ct_status, _, ct_raw = http_post(
        f"{base.rstrip('/')}/v1/messages/count_tokens",
        headers,
        {"model": model, "messages": [{"role": "user", "content": "hello"}]},
        timeout,
    )
    if ct_status == 200:
        try:
            ct = json.loads(ct_raw)
            ok = isinstance(ct.get("input_tokens"), int) and ct["input_tokens"] > 0
            result.check("count_tokens returns input_tokens", ok, ct_raw[:120])
        except json.JSONDecodeError:
            result.check("count_tokens returns JSON", False, ct_raw[:120])
    elif ct_status == 404:
        result.skip("count_tokens", "404 (acceptable: clients estimate locally)")
    else:
        result.check("count_tokens 200 or 404", False, f"status={ct_status} body={ct_raw[:120]}")

    # Native error envelope on a bad request (unknown model).
    bad_status, _, bad_raw = http_post(
        url,
        headers,
        {"model": "__berry_probe_unknown_model__", "max_tokens": 8, "messages": [{"role": "user", "content": "hi"}]},
        timeout,
    )
    result.check("unknown model refused (4xx/5xx)", 400 <= bad_status < 600, f"status={bad_status}")
    try:
        bad = json.loads(bad_raw)
        ok = isinstance(bad, dict) and isinstance(bad.get("error"), dict) and bad.get("type") == "error"
    except json.JSONDecodeError:
        ok = False
    result.check("error uses Anthropic envelope", ok, bad_raw[:200])
    return result


def probe_responses(base: str, key: str, model: str, timeout: int) -> Result:
    result = Result(f"responses ({model})")
    url = f"{base.rstrip('/')}/v1/responses"
    headers = {
        "content-type": "application/json",
        "authorization": f"Bearer {key}",
        "accept": "text/event-stream",
    }
    status, resp_headers, raw = http_post(
        url,
        headers,
        {
            "model": model,
            "input": "Reply with exactly: PONG",
            "stream": True,
            "store": False,
        },
        timeout,
    )
    result.check("stream request 200", status == 200, f"status={status} body={raw[:200]}")
    if status == 200:
        result.check(
            "content-type is event-stream",
            "text/event-stream" in resp_headers.get("content-type", ""),
            resp_headers.get("content-type", ""),
        )
        parsed = []
        for name, data in sse_events(raw):
            if data in ("[DONE]", ""):
                continue
            try:
                parsed.append((name, json.loads(data)))
            except json.JSONDecodeError:
                result.check("every data frame is JSON", False, f"bad JSON: {data[:120]}")
        types = [e.get("type") if isinstance(e, dict) else None for _, e in parsed]
        result.check("has response.created", "response.created" in types, str(types[:8]))
        result.check("has response.completed", "response.completed" in types, str(types[-8:]))
        deltas = "".join(
            e.get("delta", "") for _, e in parsed if isinstance(e, dict) and e.get("type") == "response.output_text.delta"
        )
        result.check("visible text answer present", "PONG" in deltas, f"text={deltas[:120]!r}")
        completed = next((e for _, e in parsed if isinstance(e, dict) and e.get("type") == "response.completed"), None)
        usage = (completed or {}).get("response", {}).get("usage", {}) if isinstance(completed, dict) else {}
        result.check(
            "completed carries input/output usage",
            (usage.get("input_tokens") or 0) > 0 and (usage.get("output_tokens") or 0) > 0,
            f"usage={usage}",
        )
        result.check("no upstream host/url in answer", "projects/" not in raw and "aiplatform" not in raw, "leaks upstream details")

    tool_status, _, tool_raw = http_post(
        url,
        headers,
        {
            "model": model,
            "input": "Weather in Paris?",
            "stream": True,
            "store": False,
            "tools": [{
                "type": "function",
                "name": "get_weather",
                "description": "Get the weather of a city",
                "parameters": {
                    "type": "object",
                    "properties": {"city": {"type": "string"}},
                    "required": ["city"],
                },
            }],
            "tool_choice": {"type": "function", "name": "get_weather"},
        },
        timeout,
    )
    result.check("tool call request 200", tool_status == 200, f"status={tool_status} body={tool_raw[:200]}")
    if tool_status == 200:
        t_parsed = []
        for _, data in sse_events(tool_raw):
            if data in ("[DONE]", ""):
                continue
            try:
                t_parsed.append(json.loads(data))
            except json.JSONDecodeError:
                pass
        function_call = None
        args = ""
        for event in t_parsed:
            etype = event.get("type")
            if etype == "response.output_item.done" and event.get("item", {}).get("type") == "function_call":
                function_call = event["item"]
            if etype == "response.function_call_arguments.delta":
                args += event.get("delta", "")
        if function_call is None:
            completed = next((e for e in t_parsed if e.get("type") == "response.completed"), None)
            for item in (completed or {}).get("response", {}).get("output", []) if isinstance(completed, dict) else []:
                if isinstance(item, dict) and item.get("type") == "function_call":
                    function_call = item
        result.check("function_call item streamed", bool(function_call), str([e.get("type") for e in t_parsed][:10]))
        if function_call is not None:
            result.check("function_call named get_weather", function_call.get("name") == "get_weather", str(function_call)[:160])
            args = args or function_call.get("arguments", "")
            try:
                parsed_args = json.loads(args) if args else {}
            except json.JSONDecodeError:
                parsed_args = None
            result.check("function_call arguments are valid JSON", isinstance(parsed_args, dict), f"args={args[:120]!r}")

    bad_status, _, bad_raw = http_post(
        url,
        headers,
        {"model": "__berry_probe_unknown_model__", "input": "hi", "stream": True, "store": False},
        timeout,
    )
    result.check("unknown model refused (4xx/5xx)", 400 <= bad_status < 600, f"status={bad_status}")
    try:
        bad = json.loads(bad_raw)
        ok = isinstance(bad, dict) and isinstance(bad.get("error"), dict) and "type" not in bad
    except json.JSONDecodeError:
        ok = False
    result.check("error uses OpenAI envelope", ok, bad_raw[:200])
    return result


def probe_gemini(base: str, key: str, model: str, timeout: int) -> Result:
    result = Result(f"gemini ({model})")
    url = f"{base.rstrip('/')}/v1beta/models/{model}:streamGenerateContent?alt=sse"
    headers = {
        "content-type": "application/json",
        "x-goog-api-key": key,
        "accept": "text/event-stream",
    }
    status, resp_headers, raw = http_post(
        url,
        headers,
        {"contents": [{"role": "user", "parts": [{"text": "Reply with exactly: PONG"}]}]},
        timeout,
    )
    result.check("stream request 200", status == 200, f"status={status} body={raw[:200]}")
    if status == 200:
        frames = []
        for _, data in sse_events(raw):
            if not data:
                continue
            try:
                frames.append(json.loads(data))
            except json.JSONDecodeError:
                result.check("every data frame is JSON", False, f"bad JSON: {data[:120]}")
        text = ""
        usage = {}
        finish = None
        for frame in frames:
            for candidate in frame.get("candidates", []) or []:
                for part in (candidate.get("content", {}) or {}).get("parts", []) or []:
                    text += part.get("text", "")
                if candidate.get("finishReason"):
                    finish = candidate["finishReason"]
            if isinstance(frame.get("usageMetadata"), dict):
                usage = frame["usageMetadata"]
        result.check("visible text answer present", "PONG" in text, f"text={text[:120]!r}")
        result.check(
            "usageMetadata has prompt/candidate tokens",
            (usage.get("promptTokenCount") or 0) > 0 and (usage.get("candidatesTokenCount") or 0) > 0,
            f"usage={usage}",
        )
        result.check("finishReason STOP", finish == "STOP", f"finish={finish}")
        result.check("no upstream host/url in answer", "projects/" not in raw and "aiplatform" not in raw, "leaks upstream details")

    tool_status, _, tool_raw = http_post(
        url,
        headers,
        {
            "contents": [{"role": "user", "parts": [{"text": "Weather in Paris?"}]}],
            "tools": [{
                "functionDeclarations": [{
                    "name": "get_weather",
                    "description": "Get the weather of a city",
                    "parameters": {
                        "type": "OBJECT",
                        "properties": {"city": {"type": "STRING"}},
                        "required": ["city"],
                    },
                }],
            }],
            "toolConfig": {"functionCallingConfig": {"mode": "ANY", "allowedFunctionNames": ["get_weather"]}},
        },
        timeout,
    )
    result.check("tool call request 200", tool_status == 200, f"status={tool_status} body={tool_raw[:200]}")
    if tool_status == 200:
        frames = []
        for _, data in sse_events(tool_raw):
            if not data:
                continue
            try:
                frames.append(json.loads(data))
            except json.JSONDecodeError:
                pass
        call = None
        for frame in frames:
            for candidate in frame.get("candidates", []) or []:
                for part in (candidate.get("content", {}) or {}).get("parts", []) or []:
                    if isinstance(part.get("functionCall"), dict):
                        call = part["functionCall"]
        result.check("functionCall present", bool(call), str(frames)[:200])
        if call is not None:
            result.check("functionCall named get_weather", call.get("name") == "get_weather", str(call)[:120])
            result.check("functionCall args object", isinstance(call.get("args"), dict), str(call)[:160])

    bad_status, _, bad_raw = http_post(
        url.replace(f"/models/{model}:", "/models/__berry_probe_unknown_model__:"),
        headers,
        {"contents": [{"role": "user", "parts": [{"text": "hi"}]}]},
        timeout,
    )
    result.check("unknown model refused (4xx/5xx)", 400 <= bad_status < 600, f"status={bad_status}")
    try:
        bad = json.loads(bad_raw)
        ok = isinstance(bad, dict) and isinstance(bad.get("error"), dict)
    except json.JSONDecodeError:
        ok = False
    result.check("error uses Gemini envelope", ok, bad_raw[:200])
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--base-url", required=True, help="gateway root (e.g. http://127.0.0.1:8080)")
    parser.add_argument("--api-key", required=True, help="gateway key (sent in protocol headers, never printed)")
    parser.add_argument("--anthropic-model", default="", help="model id to probe on /v1/messages")
    parser.add_argument("--responses-model", default="", help="model id to probe on /v1/responses")
    parser.add_argument("--gemini-model", default="", help="model id to probe on /v1beta/models/...:streamGenerateContent")
    parser.add_argument("--only", choices=["anthropic", "responses", "gemini"], action="append", default=[])
    parser.add_argument("--timeout", type=int, default=TIMEOUT)
    args = parser.parse_args()

    faces = args.only or ["anthropic", "responses", "gemini"]
    results: list[Result] = []
    started = time.time()
    if "anthropic" in faces and args.anthropic_model:
        results.append(probe_anthropic(args.base_url, args.api_key, args.anthropic_model, args.timeout))
    if "responses" in faces and args.responses_model:
        results.append(probe_responses(args.base_url, args.api_key, args.responses_model, args.timeout))
    if "gemini" in faces and args.gemini_model:
        results.append(probe_gemini(args.base_url, args.api_key, args.gemini_model, args.timeout))
    if not results:
        parser.error("no model given for the requested face(s): pass --anthropic-model/--responses-model/--gemini-model")
    for result in results:
        result.print()
    failed = [r for r in results if not r.ok()]
    print(f"\n{len(results) - len(failed)}/{len(results)} faces passed in {time.time() - started:.1f}s")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
