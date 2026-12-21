import importlib.util
import pathlib
import unittest


MODULE_PATH = pathlib.Path(__file__).with_name("..") / "tools" / "mihomo_exits.py"
SPEC = importlib.util.spec_from_file_location("mihomo_exits", MODULE_PATH)
MIHOMO_EXITS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MIHOMO_EXITS)


class MihomoExitCatalogTests(unittest.TestCase):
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
