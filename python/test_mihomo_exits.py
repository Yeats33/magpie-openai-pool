import importlib.util
import io
import os
import pathlib
import unittest
from unittest.mock import patch


MODULE_PATH = pathlib.Path(__file__).with_name("..") / "tools" / "mihomo_exits.py"
SPEC = importlib.util.spec_from_file_location("mihomo_exits", MODULE_PATH)
MIHOMO_EXITS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MIHOMO_EXITS)


class MihomoExitCatalogTests(unittest.TestCase):
    def test_listening_ports_reads_uid_column_and_supports_other_service_users(self):
        table = (
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
            "   0: 0100007F:61A8 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        3 12345\n"
            "   1: 0100007F:61A9 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 12346\n"
        )
        with patch("builtins.open", return_value=io.StringIO(table)), patch.dict(os.environ, {}, clear=False):
            os.environ.pop("MAGPIE_MIHOMO_LISTENER_UID", None)
            self.assertEqual(MIHOMO_EXITS.listening_ports(), {25000, 25001})
        with patch("builtins.open", return_value=io.StringIO(table)), patch.dict(
            os.environ, {"MAGPIE_MIHOMO_LISTENER_UID": "1001"}, clear=False
        ):
            self.assertEqual(MIHOMO_EXITS.listening_ports(), {25001})

    def test_single_uses_current_proxy_group_health(self):
        source = "provider"
        node = {"name": "Singapore", "type": "Vmess", "alive": False,
                "history": [{"delay": 280}]}
        key = "mp-exit-" + MIHOMO_EXITS.hashlib.sha256(
            (source + "\0" + node["name"]).encode()
        ).hexdigest()[:20]
        config = {
            "listeners": [{
                "name": key, "type": "http", "listen": "127.0.0.1",
                "port": 25000, "proxy": key,
            }]
        }
        providers = {source: {"vehicleType": "File", "proxies": [node]}}
        proxies = {
            key: {
                "all": [node["name"]], "now": node["name"], "alive": True,
            }
        }

        result = MIHOMO_EXITS.catalog(config, providers, proxies, {25000})

        self.assertEqual(len(result["nodes"]), 1)
        self.assertTrue(result["nodes"][0]["ready"])

    def test_single_is_unready_when_current_proxy_group_is_down(self):
        source = "provider"
        node = {"name": "Singapore", "type": "Vmess", "alive": True}
        key = "mp-exit-" + MIHOMO_EXITS.hashlib.sha256(
            (source + "\0" + node["name"]).encode()
        ).hexdigest()[:20]
        config = {
            "listeners": [{
                "name": key, "type": "http", "listen": "127.0.0.1",
                "port": 25000, "proxy": key,
            }]
        }
        providers = {source: {"vehicleType": "File", "proxies": [node]}}
        proxies = {
            key: {
                "all": [node["name"]], "now": node["name"], "alive": False,
            }
        }

        result = MIHOMO_EXITS.catalog(config, providers, proxies, {25000})

        self.assertFalse(result["nodes"][0]["ready"])
