import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import socket
import tempfile
import time

import yaml


class ConfigLoader(yaml.SafeLoader):
    yaml_implicit_resolvers = {
        key: [pair for pair in pairs if pair[0] != "tag:yaml.org,2002:bool"]
        for key, pairs in yaml.SafeLoader.yaml_implicit_resolvers.items()
    }


ConfigLoader.add_implicit_resolver("tag:yaml.org,2002:bool", re.compile("^(true|false)$", re.I), list("tTfF"))


def api(config, path):
    address, port = config["external-controller"].rsplit(":", 1)
    if address != "127.0.0.1" or not config["secret"]:
        raise ValueError("A protected local Mihomo controller is required")
    client = http.client.HTTPConnection(address, int(port), timeout=5)
    try:
        client.request("GET", path, headers={"Authorization": "Bearer " + config["secret"]})
        response = client.getresponse()
        if response.status != 200:
            raise RuntimeError("Cannot read Mihomo state")
        return json.load(response)
    finally:
        client.close()


def nodes(providers):
    for source, provider in providers.items():
        if provider["vehicleType"] == "Compatible":
            continue
        for node in provider["proxies"]:
            name = node["name"]
            if not name or node["type"] in {"Direct", "Reject", "Pass", "Selector", "Compatible"}:
                continue
            if re.search(r"[`\x00-\x1f]", name):
                continue
            key = hashlib.sha256((source + "\0" + name).encode()).hexdigest()[:20]
            yield "mp-exit-" + key, source, node


def render(config, providers):
    listeners = config.setdefault("listeners", [])
    groups = config.setdefault("proxy-groups", [])
    occupied = {item["name"] for item in listeners + groups}
    assigned = {int(item["port"]) for item in listeners if item["name"].startswith(("mp-exit-", "mp-ha-"))}
    port = max([24999] + [int(item["port"]) for item in listeners if item["name"].startswith("mp-exit-")])
    for key, source, node in sorted(nodes(providers)):
        if key in occupied:
            continue
        while True:
            port += 1
            if port >= 26000:
                raise ValueError("No free Mihomo exit ports")
            if port in assigned:
                continue
            try:
                with socket.socket() as check:
                    check.bind(("127.0.0.1", port))
                break
            except OSError:
                continue
        pattern = re.sub(r"([\\.^$*+?{}\[\]()|])", r"\\\1", node["name"])
        groups.append({"name": key, "type": "select", "hidden": True, "use": [source],
                       "filter": "^" + pattern + "$", "empty-fallback": "REJECT"})
        listeners.append({"name": key, "type": "http", "listen": "127.0.0.1",
                          "port": port, "proxy": key})
        occupied.add(key)


def listening_ports():
    owner = os.environ.get("MAGPIE_MIHOMO_LISTENER_UID", "").strip()
    owner_uid = int(owner) if owner else None
    with open("/proc/net/tcp") as table:
        next(table)
        rows = (line.split() for line in table)
        return {int(row[1].split(":")[1], 16) for row in rows
                if len(row) > 7 and row[1].startswith("0100007F:") and row[3] == "0A" and
                (owner_uid is None or int(row[7]) == owner_uid)}


def catalog(config, providers, proxies, ports):
    index = {key: node for key, source, node in nodes(providers)}
    result = []
    for item in config.get("listeners", []):
        key = item["name"]
        if not re.fullmatch("mp-exit-[a-f0-9]{20}", key):
            continue
        node = index.get(key)
        port = item["port"]
        group = proxies.get(key, {})
        valid = (item.get("proxy") == key and item.get("listen") == "127.0.0.1" and
                 item.get("type") == "http" and port in ports and node and
                 group.get("all") == [node["name"]] and group.get("now") == node["name"])
        label = node["name"] if node else "已移除"
        if re.search(r"@|://|(?:\d+\.){3}\d+|[a-zA-Z0-9_-]{32,}", label):
            label = "节点 " + key[-6:]
        history = node.get("history") if node else None
        delay = history[-1].get("delay") if history else None
        result.append({"id": key[8:], "port": port, "label": label[:80],
                       "ready": bool(valid and group.get("alive") is True),
                       "delay": delay if delay else None})
    singles = {"mp-exit-" + item["id"]: item for item in result}
    for item in config.get("listeners", []):
        key = item["name"]
        match = re.fullmatch(r"mp-ha-([A-Z]{2})-(\d{2})", key)
        if not match:
            continue
        group = proxies.get(key, {})
        members = group.get("all") or []
        if (group.get("type") != "Fallback" or len(members) != 4 or len(set(members)) != 4 or
                not all(member in singles for member in members) or
                item.get("proxy") != key or item.get("listen") != "127.0.0.1" or item.get("type") != "http"):
            continue
        for member in members:
            singles[member]["reserved"] = True
        current = group.get("now")
        selected = proxies.get(current, {})
        history = (selected.get("extra") or {}).get(group.get("testUrl"), {}).get("history") or []
        delay = history[-1].get("delay") if history else None
        slot = members.index(current) if current in members else -1
        active = "主" if slot == 0 else f"备{slot}" if slot > 0 else "未知"
        result.append({"id": hashlib.sha256(key.encode()).hexdigest()[:20], "port": item["port"],
                       "label": f"{match[1]} {match[2]} · 1 主 3 备 · {active}", "fallback": True,
                       "ready": bool(item["port"] in ports and slot >= 0 and delay and
                                     singles[current]["ready"]), "delay": delay or None})
    return {"at": int(time.time() * 1000), "nodes": result}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["render", "publish"])
    parser.add_argument("config", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    config = yaml.load(args.config.read_text(), Loader=ConfigLoader)
    providers = api(config, "/providers/proxies")["providers"]
    if args.command == "render":
        render(config, providers)
        with args.output.open("x") as output:
            yaml.safe_dump(config, output, allow_unicode=True, sort_keys=False)
    else:
        data = catalog(config, providers, api(config, "/proxies")["proxies"], listening_ports())
        with tempfile.NamedTemporaryFile(mode="w", dir=args.output.parent, delete=False) as output:
            json.dump(data, output)
            os.fchmod(output.fileno(), 0o640)
        os.replace(output.name, args.output)


if __name__ == "__main__":
    os.umask(0o077)
    main()
