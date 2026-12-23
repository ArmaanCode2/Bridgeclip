import logging
import time

import pytest

from clip_engine.logging_safety import SafeDiagnosticsFilter, safe_log_text


def test_log_filter_removes_urls_paths_and_credentials():
    record = logging.LogRecord(
        name="test", level=logging.ERROR, pathname=__file__, lineno=1,
        msg="Download https://example.com/video?token=value from /Users/person/private/file.mp4 Authorization: Bearer secret-value",
        args=(), exc_info=None,
    )
    assert SafeDiagnosticsFilter().filter(record)
    text = record.getMessage()
    assert "example.com" not in text
    assert "person" not in text
    assert "secret-value" not in text


def test_log_filter_removes_json_credentials():
    record = logging.LogRecord(
        name="test", level=logging.ERROR, pathname=__file__, lineno=1,
        msg='Provider rejected {"api_key":"secret-value"}', args=(), exc_info=None,
    )
    assert SafeDiagnosticsFilter().filter(record)
    assert "secret-value" not in record.getMessage()


def test_redacts_single_quoted_suffixed_spaced_and_bare_secrets_and_urls():
    secrets = [
        ("{'api_key': 'secret123'}", "secret123"),
        ("{'Authorization': 'Bearer tok123xyz'}", "tok123xyz"),
        ("Authorization: Token drfsecret123", "drfsecret123"),
        ("Authorization: Api-Key myapikey99", "myapikey99"),
        ("openrouter_api_key='orsecret99'", "orsecret99"),
        ("aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtn"),
        ("secret_key='mysecretval'", "mysecretval"),
        ("password_hash='pwhash123'", "pwhash123"),
        ("api_key = 'has space secret'", "space"),
        ("password: 'foo bar'", "bar"),
        ('api_key: "unclosedsecret123', "unclosedsecret123"),
        ('api_key: "tok_' + "x" * 520 + '"', "xxxxxxxx"),
        ("token=" + "A" * 600, "A" * 50),
        ('{"api_key":"part1\\"secretpart2"}', "secretpart2"),
        ("AIzaSyFakeKeyValue00000000000000000000", "AIzaSyFake"),
        ("sk-or-v1-0123456789abcdef0123456789", "sk-or-v1-"),
        ("key_sk-or-v1-0123456789abcdef0123456789", "sk-or-v1-"),
        ("hf_0123456789abcdefghijklmnop", "hf_012345"),
        ("AKIA0123456789ABCDEF", "AKIA012345"),
        ("ghp_0123456789abcdefghij12345", "ghp_012345"),
        ("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890", "eyJhbGciOi"),
        ("socks5h://proxyuser:proxypass@proxy:1080", "proxypass"),
        ("redis://:secretpass@cache:6379/0", "secretpass"),
        ("postgres://dbuser:dbpass@db.internal:5432/app", "dbpass"),
        ("ssh://SECRETTOKEN@host/repo", "SECRETTOKEN"),
        ("git://SECRETTOKEN@host/repo", "SECRETTOKEN"),
        ("Authorization: Bearer 'secret123'", "secret123"),
        ('Authorization: Bearer "secret123"', "secret123"),
        ('api_key="line1\nsecretline2"', "secretline2"),
        ("very_long_environment_variable_prefix_for_app_api_key=secret123", "secret123"),
        ("api_key_primary_value=secret123", "secret123"),
        ('{\\"api_key\\":\\"mysecretvalue99\\"}', "mysecretvalue99"),
        ("AKIA0123456789ABCDEF_suffix", "AKIA012345"),
        ("hf_0123456789abcdefghijklmnop_extra", "hf_012345"),
        ("ghp_0123456789abcdefghij12345_extra", "ghp_012345"),
    ]
    for raw, needle in secrets:
        redacted = safe_log_text(raw)
        assert needle not in redacted, f"leaked {needle!r} from {raw!r}: {redacted!r}"

    assert safe_log_text("https://example.com/v?token=secret123&x=1") == "[redacted URL]"

    for safe in ("disk-full", "task-manager", "Basic setup", "tokens: 120", "max_token_count: 500"):
        assert safe_log_text(safe) == safe

    for nasty in (
        "token." * 5000 + "!",
        "https://" + ":" * 20000 + "x",
        "ftp://" + ":" * 20000 + "x",
        'api_key="' + "\\\\" * 10000 + "x",
        ('token' * 10 + ' ') * 4000,
    ):
        start = time.monotonic()
        safe_log_text(nasty)
        assert time.monotonic() - start < 0.25


@pytest.mark.parametrize("raw, needle", [
    # The three strings from the bug report, exactly.
    ("{'api_key': 'secret123'}", "secret123"),
    ("AIzaSyFakeKeyValue0000000000000", "AIzaSyFake"),
    ("socks5h://u:p@proxy:1080", "u:p"),
    # An unquoted value ends at a space or a separator, not at a quote or bracket inside it.
    ("password=b'hunter2xx'", "hunter2xx"),
    ("password=ab)cdSECRET", "cdSECRET"),
    ("password=ab'cdSECRET", "cdSECRET"),
    ("password=ab]cdSECRET", "cdSECRET"),
    ("password=ab>cdSECRET", "cdSECRET"),
    ("password='ab'cdSECRET", "cdSECRET"),
    ('password="ab"cdSECRET', "cdSECRET"),
    # Python bytes, and headers as pairs.
    ("{b'api_key': b'secret123'}", "secret123"),
    ("{b'Authorization': b'Bearer tok123xyz'}", "tok123xyz"),
    ("[('Authorization', 'Bearer tok123xyz')]", "tok123xyz"),
    ('[["x-api-key", "secret 123"]]', "secret 123"),
    ("(b'authorization', b'plainsecret')", "plainsecret"),
    ('{\\"headers\\":[[\\"Authorization\\", \\"Bearer tok123xyz\\"]]}', "tok123xyz"),
    # Schemes whose credential is spread along the line.
    ('Authorization: Digest username="bob", realm="r", response="6629fae49393a05397450978507c4ef1"', "6629fae4"),
    ("Proxy-Authorization: NTLM TlRMTVNTUAABAAAAB4IIogAAAAA= extra", "TlRMTVNT"),
    ("-H 'Authorization: AWS4-HMAC-SHA256 Credential=AKID/20261222/us-east-1, SignedHeaders=host, Signature=fe5f80f77d5fa3be'", "fe5f80f7"),
    # A scheme with no header name before it.
    ("sent Bearer tok123xyz", "tok123xyz"),
    ("sent bearer 'AbCdEfGhIjKl'", "AbCdEfGhIjKl"),
    ("sent Bearer abcdefghijklmnopqrstuvwxyz", "abcdefghijklm"),
    ("curl said Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpw"),
    ("curl said Basic dXNlcjpwYXNz", "dXNlcjpw"),
    # A value that is itself a secret's name must not hide where the next secret starts.
    ('{"grant_type": "password", "password": "hunter2xyzQ"}', "hunter2xyzQ"),
    ('{"grant_type":"password","password":"hunter2xyzQ"}', "hunter2xyzQ"),
    ("{'type': 'token', 'token': 'hunter2xyzQ'}", "hunter2xyzQ"),
    ('{\\"grant_type\\": \\"password\\", \\"password\\": \\"hunter2xyzQ\\"}', "hunter2xyzQ"),
    ('"secret"=""&token="hunter2xyzQ"', "hunter2xyzQ"),
    ("('secret','abc'&secret = Basic hunter2xyzQ)", "hunter2xyzQ"),
    ('secret=abc&token="hunter2xyzQ"', "hunter2xyzQ"),
    ("password=ab&cdSECRET", "cdSECRET"),
    ('Authorization: Token token="hunter2xyzQ"', "hunter2xyzQ"),
    ('Authorization: Token token="abc", nonce="hunter2xyzQ"', "hunter2xyzQ"),
    ('HTTP_AUTHORIZATION=Digest username="bob", response="hunter2xyzQ"', "hunter2xyzQ"),
    ('password=\\"hunter2xyzQ', "hunter2xyzQ"),
    ('password=\\"ab\\"cdSECRET', "cdSECRET"),
    ("a." * 60 + "token=hunter2xyzQ", "hunter2xyzQ"),
    ("token: token\nsecret: hunter2xyzQ", "hunter2xyzQ"),
    ("secret: \napi_key: hunter2xyzQ", "hunter2xyzQ"),
    ("password:\n  hunter2xyzQ", "hunter2xyzQ"),
    # A value that ends like a secret's name, and text that ends like one just before the next secret.
    ("password=SuperSecret: 401 denied", "Super"),
    ("password=hunter2token: bad", "hunter2"),
    ("x-api-key: 9f8e7d6c-secret: rejected by server", "9f8e7d6c"),
    ("Authorization: Bearer abc123token=", "abc123"),
    ("api_key=c2VjcmV0c2VjcmV0token=", "c2Vjcm"),
    ('{"callback": "/cb?token=", "password": "hunter2xyzQ"}', "hunter2xyzQ"),
    ('{"label": "Password:", "password": "hunter2xyzQ"}', "hunter2xyzQ"),
    ('{"msg": "invalid token:", "api_key": "hunter2xyzQ"}', "hunter2xyzQ"),
    ("{'label': 'Password:', 'password': 'hunter2xyzQ'}", "hunter2xyzQ"),
    ("token: token = hunter2xyzQ", "hunter2xyzQ"),
    ("x-api-key=Basic =hunter2xyzQ", "hunter2xyzQ"),
    # A path with a space in it, as a secret's value.
    ("secret=/Users/jane doe/keys/k.pem", "doe"),
    # A web address running up to a secret's name must not hide it from view.
    ('{"base_url":"https://api.example.com/v1","api_key": "hunter2xyzQ", "model": "m"}', "hunter2xyzQ"),
    ("url=https://api.example.com/v1,password: hunter2xyzQ", "hunter2xyzQ"),
    ("POST https://api.example.com/v1/token: hunter2xyzQ", "hunter2xyzQ"),
    ('if api_key == "hunter2xyzQ"', "hunter2xyzQ"),
    ("{:password=>'hunter2xyzQ'}", "hunter2xyzQ"),
    ("[('Authorization', 'Bearer cut off tok123xyz", "tok123xyz"),
    ("id_eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890", "eyJhbGciOi"),
    # A numbered name: password2=, API_KEY_2:, token1_secret=, in each way a name is written.
    ("password2=hunter2xyzQ", "hunter2xyzQ"),
    ("PASSWORD_2: hunter2xyzQ", "hunter2xyzQ"),
    ("api_key-02 = 'hunter2 xyzQ'", "xyzQ"),
    ("openrouter_api_key3=hunter2xyzQ", "hunter2xyzQ"),
    ("token1_secret=hunter2xyzQ", "hunter2xyzQ"),
    ("password_hash2=hunter2xyzQ", "hunter2xyzQ"),
    ("secret_key_2_value=hunter2xyzQ", "hunter2xyzQ"),
    ("token20261222=Bearer hunter2xyzQ", "hunter2xyzQ"),
    ('{"password2": "hunter2xyzQ", "n": 3}', "hunter2xyzQ"),
    ("{'api_key_2': 'hunter2xyzQ'}", "hunter2xyzQ"),
    ('{\\"token2\\":\\"hunter2xyzQ\\"}', "hunter2xyzQ"),
    ("[('x-api-key-2', 'hunter2xyzQ')]", "hunter2xyzQ"),
    ("password=ab&password2=hunter2xyzQ", "hunter2xyzQ"),
    # An empty value before an aligned "token =" or "api-key :" line: that name is no scheme of the first one.
    ("password:\ntoken     = hunter2xyzQ", "hunter2xyzQ"),
    ("api_key_1 =\ntoken     = hunter2xyzQ", "hunter2xyzQ"),
    ("password2:\napi-key   : hunter2xyzQ", "hunter2xyzQ"),
    ("password2: Token  = hunter2xyzQ", "hunter2xyzQ"),
    # A numbered name must not take away what a plain one inside its value hides.
    ("(\"token2\", \"x ('token', \")hunter2xyzQ\")", "hunter2xyzQ"),
])
def test_redacts_the_whole_credential(raw, needle):
    assert needle not in safe_log_text(raw)


@pytest.mark.parametrize("text", [
    "disk-full", "task-manager", "Basic setup", "tokens: 120", "max_token_count: 500",
    "Bearer authentication failed", "Bearer token is missing", 'WWW-Authenticate: Bearer realm="api", error="invalid_request"',
    "Basic transcription finished", "Basic OpenRouter checks passed", "Authorization failed with 401",
    "the word 'tokens', 'captions' and 'clips'", "Missing 'api_key', 'model' and 'url' in the request",
    "KeyError: missing keys ['password', 'username']", "Basic H264 encoding failed", "Basic 1080 render",
    "Bearer openRouter key rejected", "Basic 12345678 frames rendered",
    "password2 is too short", "Missing 'token1' and 'token2' in the request", "tokens2: 120", "h264: 30 fps",
])
def test_ordinary_diagnostics_stay_readable(text):
    assert safe_log_text(text) == text


def test_a_message_after_a_bearer_header_is_kept():
    assert safe_log_text("Authorization: Bearer tok123xyz was refused with 401") == "[redacted credential] was refused with 401"


def test_a_sentence_after_an_authorization_value_is_kept():
    text = safe_log_text("authorization: missing; retrying job 12 with provider groq")
    assert text == "[redacted credential]; retrying job 12 with provider groq"


def test_an_address_and_a_credential_each_say_what_they_were():
    assert safe_log_text("GET https://api.example.com/v1 failed, api_key=x") == "GET [redacted URL] failed, [redacted credential]"
    assert safe_log_text("cannot open /Users/jane/clip.mp4: token=x expired") == "cannot open [redacted path]: [redacted credential] expired"


def test_other_fields_of_a_log_line_are_kept():
    assert safe_log_text("authorization=ok user=bob status=200 job=12") == "[redacted credential] user=bob status=200 job=12"
    assert safe_log_text('{"model": "m1", "api_key": "x", "n": 3}') == '{"model": "m1", "[redacted credential], "n": 3}'


def test_an_authorization_line_ends_at_its_line():
    text = safe_log_text('Authorization: Digest username="bob", response="6629fae4"\nHost: refused')
    assert text == "[redacted credential]\nHost: refused"


@pytest.mark.parametrize("nasty", [
    "Bearer " * 14000, "Bearer " + "a" * 100000, "Bearer " + "a." * 50000 + "!", "Bearer" + " " * 100000,
    "Basic " + "A" * 100001, "Basic " + "aA" * 50000 + "!", "Basic" + " " * 100000,
    "authorization" * 7500, "authorization:" * 7000, "a-" * 50000 + "authorization", "authorization" + " " * 100000,
    "'token', " * 11000, "token'" + " " * 100000, "token'," * 14000, "password=b'" + "\\" * 100000,
    "password='" + "'" * 100000, "token=" + "'\"" * 50000, "AIza" * 25000, "-eyJ" * 25000, "a.eyJ" * 20000,
    "('token', '" * 9000, "[[" * 50000, "('token','" + "\\'" * 50000, "password=" + "&" * 100000, "token=" + "=\"" * 50000,
    "password=" + "&a" * 50000, "token=" * 17000, "token='" * 14000, "token=\"" * 14000, "token=\\\"" * 12000, "token: " * 14000,
    "token='\\'" * 11000, "token==" * 14000, "Bearer aB" + "a" * 100000, "token" * 20000, "token_key" * 11000,
    "token1" * 16000, "token_1" * 14000, "token" + "1" * 100000, "token" + "_1" * 50000, "token_key1_2" * 8000, "password2=" * 10000,
], ids=lambda text: text[:14])
def test_long_input_takes_linear_time(nasty):
    start = time.monotonic()
    safe_log_text(nasty)
    assert time.monotonic() - start < 0.25


def test_the_samples_the_app_is_tested_with_too():
    """BUG-310: src/main/log-redaction.ts has the same rules, and its test reads the same file."""
    import json
    from pathlib import Path

    samples = json.loads((Path(__file__).parents[2] / "tests/fixtures/log-redaction.json").read_text(encoding="utf-8"))
    assert len(samples["hidden"]) > 100 and len(samples["readable"]) > 20
    assert [raw for raw, needle in samples["hidden"] if needle in safe_log_text(raw)] == []
    assert [text for text in samples["readable"] if safe_log_text(text) != text] == []
