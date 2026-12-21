import logging
import time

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
