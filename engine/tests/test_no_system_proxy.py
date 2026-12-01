"""BUG-003: the engine's HTTP clients connect directly, never through a system proxy.

Main strips the proxy variables from the worker's environment, but on Windows httpx (through
urllib.request.getproxies) also reads the proxy from the registry. bridge/network_guard.py then
refuses that loopback or private proxy address, so every provider request failed for users with
a local proxy (Clash, Fiddler) or a corporate one. A client with its own transport reads no proxy
at all, and its transport still honours SSL_CERT_FILE, which main passes on purpose.
"""

import ast
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from clip_engine.services.ai_client import get_ai_client

ENGINE = Path(__file__).resolve().parents[1] / "clip_engine"
LOOPBACK_PROXY = {"http": "http://127.0.0.1:9", "https": "http://127.0.0.1:9"}


@pytest.fixture
def system_proxy(monkeypatch):
    """The Windows 'Use a proxy server' setting as httpx sees it."""
    monkeypatch.setattr(httpx._utils, "getproxies", lambda: dict(LOOPBACK_PROXY))


def test_the_fixture_does_make_a_default_client_use_the_proxy(system_proxy):
    # Control: without a transport of its own, httpx would send requests to the proxy.
    assert httpx.AsyncClient()._mounts


@pytest.mark.parametrize("provider", ["openrouter", "gemini", "openai-compatible"])
def test_provider_clients_ignore_the_system_proxy(system_proxy, provider):
    settings = SimpleNamespace(ai_provider=provider, openrouter_api_key="k", openrouter_base_url="https://openrouter.ai/api/v1",
                               gemini_api_key="k", openai_compatible_api_key="k", openai_compatible_url="http://192.168.1.5:11434/v1")
    client = get_ai_client(settings)
    assert client._mounts == {}


def test_provider_clients_still_trust_a_company_ca_from_ssl_cert_file(monkeypatch, tmp_path):
    # Why an own transport rather than trust_env=False: it keeps SSL_CERT_FILE (a company's own CA).
    import certifi
    one_ca = certifi.contents().split("-----END CERTIFICATE-----")[0] + "-----END CERTIFICATE-----\n"
    ca_file = tmp_path / "company-ca.pem"
    ca_file.write_text(one_ca, encoding="utf-8")
    monkeypatch.setenv("SSL_CERT_FILE", str(ca_file))
    client = get_ai_client(SimpleNamespace(ai_provider="openrouter", openrouter_api_key="k", openrouter_base_url="https://openrouter.ai/api/v1"))
    assert len(client._transport._pool._ssl_context.get_ca_certs()) == 1  # certifi's full bundle has over 100


def _always_direct(call: ast.Call) -> bool:
    """A transport that is always constructed (also as `injected or httpx.AsyncHTTPTransport()`), or trust_env=False."""
    for keyword in call.keywords:
        value = keyword.value
        if keyword.arg == "trust_env" and isinstance(value, ast.Constant) and value.value is False:
            return True
        if keyword.arg == "transport" and (isinstance(value, ast.Call) or (
                isinstance(value, ast.BoolOp) and isinstance(value.op, ast.Or) and isinstance(value.values[-1], ast.Call))):
            return True
    return False


def test_every_engine_http_client_has_its_own_transport():
    offenders = []
    for path in sorted(ENGINE.rglob("*.py")):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in ("AsyncClient", "Client")
                    and isinstance(node.func.value, ast.Name) and node.func.value.id == "httpx" and not _always_direct(node)):
                offenders.append(f"{path.relative_to(ENGINE)}:{node.lineno}")
    assert offenders == []
