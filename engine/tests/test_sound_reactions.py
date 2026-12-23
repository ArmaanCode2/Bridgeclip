"""Reactions heard in the stream's sound (docs/CLIP_PICKING_PLAN.md Phase 3)."""
import asyncio
import base64
import json
import os
import shutil
import subprocess

import numpy as np
import pytest

from clip_engine.services import clip_judge
from clip_engine.services import sound_reactions as sr
from clip_engine.services.intelligence_planner import REACTION_CLIP_RULE, SOUND_REACTIONS_RULE, choose_closeups
from tests.test_clip_selection import RoutingClient, no_sleep, plan  # noqa: F401 (fixture)
from tests.test_picture_strips import FakeStrips, decode, images_in, is_judge, judge_answer, texts_in
from tests.test_planner import clip, completion, make_planner

NONE = {kind: 0.0 for kind in sr.KINDS}
FFMPEG = shutil.which('ffmpeg')
needs_ffmpeg = pytest.mark.skipif(not FFMPEG, reason='needs ffmpeg on PATH (engine-bin)')


def scores(seconds, loud=None, kinds=None, game=None):
    """Made-up scan results: -40 dBFS throughout unless `loud` says otherwise, nothing heard unless `kinds` does."""
    loudness = [loud.get(s, -40.0) if loud else -40.0 for s in range(seconds)]
    windows = seconds // 2
    return sr.Scores(loudness, [{**NONE, **(kinds or {}).get(w, {})} for w in range(windows)],
                     [(game or {}).get(w, 0.0) for w in range(windows)])


def test_a_clear_laugh_is_a_reaction_and_its_confidence_is_the_models_own():
    heard = sr.find_reactions(scores(600, kinds={100: {'laugh': 0.5}, 200: {'laugh': 0.25}}, loud={200: -25.0, 201: -25.0}))
    # 0.25 is below the bar for a laugh, however loud.
    assert [(r['at_seconds'], r['kind'], r['confidence']) for r in heard] == [(201, 'laugh', 0.5)]


def test_a_shout_or_scream_louder_than_its_minute_needs_less_and_a_quiet_one_more():
    loud = {400: -32.0, 401: -32.0, 800: -20.0, 801: -20.0}
    heard = sr.find_reactions(scores(1200, loud=loud, kinds={200: {'scream': 0.22}, 400: {'shout': 0.14}, 500: {'scream': 0.28}}))
    # The scream at 400 s is 8 dB up and the shout at 800 s 20 dB up: both bursts, so 0.12 is enough.
    assert [(r['at_seconds'], r['kind']) for r in heard] == [(401, 'scream'), (801, 'shout')]
    # A scream quieter than its minute (a game voice, often) needs the full 0.3: 0.28 at 1000 s isn't kept.
    assert all(r['at_seconds'] != 1001 for r in heard)
    # Between: 5 dB up and 0.22 is a scream; 2 dB up is not enough to lower the bar.
    assert sr._floor('scream', 5.0) == sr.LOUDER_CONFIDENCE and sr._floor('scream', 2.0) == sr.MIN_CONFIDENCE
    assert sr._floor('laugh', 20.0) == sr.MIN_CONFIDENCE


def test_game_sound_or_music_louder_than_the_reaction_rules_it_out_and_a_quiet_gasp_is_breathing():
    assert sr.find_reactions(scores(600, kinds={100: {'laugh': 0.5}}, game={100: 0.6})) == []
    assert len(sr.find_reactions(scores(600, kinds={100: {'laugh': 0.5}}, game={100: 0.4}))) == 1
    assert sr.find_reactions(scores(600, kinds={100: {'gasp': 0.6}}, loud={200: -45.0, 201: -45.0})) == []
    assert len(sr.find_reactions(scores(600, kinds={100: {'gasp': 0.6}}, loud={200: -35.0, 201: -35.0}))) == 1
    # Each kind is checked: a near-miss laugh doesn't hide a scream that qualifies.
    both = sr.find_reactions(scores(600, kinds={100: {'laugh': 0.28, 'scream': 0.21}}, loud={200: -34.0, 201: -34.0}))
    assert [r['kind'] for r in both] == ['scream']
    # Speech starting after a pause is not a reaction: nothing heard, nothing kept (it used to be "sudden loud").
    assert sr.find_reactions(scores(600, loud={**{s: -60.0 for s in range(296, 300)}, 300: -20.0, 301: -20.0})) == []


def test_reactions_keep_their_distance_and_their_number_and_their_video_times():
    many = {w: {'laugh': 0.31 + w / 10000} for w in range(0, 1000, 5)}
    heard = sr.find_reactions(scores(2000, kinds=many), offset=100, limit=8)
    assert len(heard) == 8
    times = [r['at_seconds'] for r in heard]
    assert all(b - a >= sr.MIN_GAP_SECONDS for a, b in zip(times, times[1:]))
    # Window 995 (the strongest) starts 1990 s into the scan; the scan started at 100 s: 2091 s of video.
    assert 2091 in times
    assert sr.max_reactions(600) == 20 and sr.max_reactions(5 * 3600) == 75 and sr.max_reactions(20 * 3600) == 90


def test_the_sound_model_runs_on_raw_audio():
    model = sr.SoundModel()
    rng = np.random.default_rng(1)
    kinds, game = model.score((rng.standard_normal((3, 32000)) * 0.05).astype(np.float32))
    assert len(kinds) == 3 and len(game) == 3 and set(kinds[0]) == set(sr.KINDS)
    assert all(0.0 <= value <= 1.0 for row in kinds for value in row.values())
    assert max(row['laugh'] for row in kinds) < sr.MIN_CONFIDENCE


class Silent:
    """A sound model that hears nothing, counting what it's asked."""

    def __init__(self):
        self.windows = 0

    def score(self, windows):
        self.windows += len(windows)
        return [dict(NONE) for _ in windows], [0.0 for _ in windows]


def make_video(path, audio_filter, seconds=150, audio_delay=None):
    command = [FFMPEG, '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', f'color=c=black:s=64x64:r=5:d={seconds}']
    if audio_delay:
        command += ['-itsoffset', str(audio_delay)]
    command += ['-f', 'lavfi', '-i', f"aevalsrc='{audio_filter}':s=16000:d={seconds}", '-map', '0:v', '-map', '1:a',
                '-c:v', 'libx264', '-c:a', 'aac', '-y', str(path)]
    subprocess.run(command, check=True)
    return str(path)


@needs_ffmpeg
def test_listening_reads_the_sound_a_minute_at_a_time_on_the_videos_clock(tmp_path):
    video = make_video(tmp_path / 'sound.mp4', 'if(between(t,100,104),0.8,0.01)*sin(2*PI*440*t)')
    heard = sr.listen(video, model=Silent())
    assert 148 <= len(heard.loudness) <= 150 and heard.complete
    assert heard.loudness[102] - heard.loudness[50] > 30
    # A range keeps the video's times: the loud stretch is still 100-104 s.
    report = sr.scan(video, 150.0, start=61, end=120, model=Silent())
    assert report['status'] == 'checked' and report['start_seconds'] == 60 and 58 <= report['seconds'] <= 60
    ranged = sr.listen(video, 60, 60, Silent())
    assert ranged.loudness[42] - ranged.loudness[10] > 30


@needs_ffmpeg
def test_a_late_starting_sound_track_stays_on_the_videos_clock(tmp_path):
    # The sound starts 3 s after the picture, as after a stream reconnect: the burst is at video 73-77 s.
    video = make_video(tmp_path / 'late.mp4', 'if(between(t,70,74),0.8,0.01)*sin(2*PI*440*t)', seconds=120, audio_delay=3)
    heard = sr.listen(video, model=Silent())
    loudest = max(range(len(heard.loudness)), key=lambda s: heard.loudness[s])
    assert 73 <= loudest <= 77


@needs_ffmpeg
def test_a_video_with_no_sound_or_a_cut_off_file_is_reported_as_such(tmp_path):
    silent = tmp_path / 'silent.mp4'
    subprocess.run([FFMPEG, '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=64x64:r=5:d=20',
                    '-c:v', 'libx264', '-y', str(silent)], check=True)
    assert sr.scan(str(silent), 20.0, model=Silent()) == {'status': 'skipped', 'reason': 'no_audio'}
    whole = make_video(tmp_path / 'whole.mkv', '0.3*sin(2*PI*440*t)', seconds=300)
    cut = tmp_path / 'cut.mkv'
    data = open(whole, 'rb').read()
    cut.write_bytes(data[:len(data) // 3])
    report = sr.scan(str(cut), 300.0, model=Silent())
    assert report['status'] == 'checked' and report['seconds'] < 200
    if report.get('partial'):
        assert "couldn't be read" in sr.summary(report)


def test_a_missing_file_is_skipped_not_failed(tmp_path):
    assert sr.scan(str(tmp_path / 'missing.mp4'), 600.0)['status'] == 'skipped'
    assert sr.scan(str(tmp_path / 'missing.mp4'), 1.0)['reason'] == 'too_short'
    assert 'skipped' in sr.summary({'status': 'skipped', 'reason': 'error'})
    line = sr.summary({'status': 'checked', 'seconds': 600, 'reactions': [{'kind': 'laugh'}, {'kind': 'laugh'}, {'kind': 'scream'}]})
    assert line == 'Heard 3 reactions in the sound (2 laugh, 1 scream).'


def test_close_ups_take_the_strongest_from_the_sound_and_the_chat_in_turn():
    sound = [{'at_seconds': t, 'kind': 'laugh', 'confidence': c} for t, c in ((100, 0.9), (110, 0.8), (500, 0.4))]
    chat = [{'at_seconds': t, 'kind': 'funny', 'strength': s} for t, s in ((300, 9.0), (305, 8.0), (900, 2.0))]
    chosen = choose_closeups(sound, chat, limit=4)
    assert [(m['at'], m['source'], m['order']) for m in chosen] == [(100, 'sound', 0), (300, 'chat', 1), (500, 'sound', 2), (900, 'chat', 3)]
    assert chosen[0]['before'] == 8.0 and chosen[1]['before'] == 20.0
    assert choose_closeups(None, None) == []


class StripsWithCloseups(FakeStrips):
    def __init__(self):
        super().__init__()
        self.moments, self.max_strips = [], []

    async def strips(self, start, end, max_strips=12):
        self.max_strips.append(max_strips)
        return await super().strips(start, end)

    async def moment_strip(self, at, before, after):
        self.moments.append(at)
        return {'base64': self.picture, 'mime_type': 'image/jpeg', 'start': at - before, 'end': at + after, 'frames': 9, 'spacing': 2.25}


def planner_answering(monkeypatch, sees=True, clips=None, **settings):
    planner = make_planner(**settings)
    reply = json.dumps({'insights': 'x', 'clips': clips or [clip(100, 130)]})
    planner._http_client = RoutingClient(lambda p: (200, completion(judge_answer(p) if is_judge(p) else reply)))
    monkeypatch.setattr(planner, 'sees_images', lambda: sees)
    return planner


def test_the_pickers_rule_names_only_the_kinds_the_scan_reports():
    # Crying and a separate "sudden loud" kind were dropped from the scan; the picker isn't told they exist.
    rule = SOUND_REACTIONS_RULE.lower()
    assert all(kind in rule for kind in sr.KINDS)
    assert 'crying' not in rule and 'sudden loud' not in rule


def test_the_picker_hears_the_reactions_in_its_part_and_sees_close_ups(monkeypatch):
    planner = planner_answering(monkeypatch)
    made = StripsWithCloseups()
    heard = [{'at_seconds': 120, 'kind': 'scream', 'confidence': 0.6, 'louder_db': 12.0},
             {'at_seconds': 250, 'kind': 'laugh', 'confidence': 0.4, 'louder_db': 2.0}]
    plan(planner, 300, max_clips=2, picture_strips=made, sound_reactions=heard)
    request = [p for p in planner._http_client.payloads if not is_judge(p)][0]
    system, text = request['messages'][0]['content'], texts_in(request)
    assert SOUND_REACTIONS_RULE.strip() in system and REACTION_CLIP_RULE.strip() in system
    block = next(part['text'] for part in request['messages'][1]['content'] if part.get('text', '').startswith('SOUND REACTIONS IN THIS PART'))
    assert json.loads(block.split('\n', 1)[1]) == [{'at_seconds': 120, 'kind': 'scream', 'confidence': 0.6},
                                                   {'at_seconds': 250, 'kind': 'laugh', 'confidence': 0.4}]
    # Two close-ups, and the regular strips made room for them: never more than 12 pictures.
    assert sorted(made.moments) == [120, 250] and made.max_strips == [10]
    assert 'Close-up around the scream heard in the sound at 120s (frames 112s to 130s):' in text
    assert images_in(request) == 3


def test_a_part_shows_its_strongest_close_ups_and_only_from_the_jobs_range(monkeypatch):
    planner = planner_answering(monkeypatch)
    made = StripsWithCloseups()
    heard = [{'at_seconds': 30 + 40 * i, 'kind': 'laugh', 'confidence': 0.31 + 0.1 * i, 'louder_db': 1.0} for i in range(6)]
    plan(planner, 300, max_clips=2, picture_strips=made, sound_reactions=heard)
    # Six in one part, four shown: the four strongest (the latest here), not the earliest.
    assert sorted(made.moments) == [110, 150, 190, 230]
    ranged = planner_answering(monkeypatch)
    made = StripsWithCloseups()
    plan(ranged, 600, max_clips=2, picture_strips=made, sound_reactions=[
        {'at_seconds': 50, 'kind': 'laugh', 'confidence': 0.9, 'louder_db': 1.0},
        {'at_seconds': 260, 'kind': 'scream', 'confidence': 0.5, 'louder_db': 9.0}],
         jev_enabled=True, start_time_seconds=200, end_time_seconds=320)
    # With Jev the sound is heard beyond the range; close-ups are of moments inside it.
    assert made.moments == [260]


def test_with_listening_off_a_chat_job_gets_no_close_ups_or_reaction_rule(monkeypatch):
    planner = planner_answering(monkeypatch)
    made = StripsWithCloseups()
    chat = [{'at_seconds': 120, 'people_typing': 40, 'usually_typing': 5, 'kind': 'funny', 'common_words': [], 'messages': ['LMAO'], 'strength': 9.0}]
    plan(planner, 300, max_clips=2, picture_strips=made, chat_reactions=chat)
    request = [p for p in planner._http_client.payloads if not is_judge(p)][0]
    assert made.moments == [] and made.max_strips == [12]
    assert REACTION_CLIP_RULE.strip() not in request['messages'][0]['content']


def test_without_pictures_the_picker_still_hears_the_reactions(monkeypatch):
    planner = planner_answering(monkeypatch, sees=False)
    plan(planner, 300, max_clips=2, sound_reactions=[{'at_seconds': 120, 'kind': 'laugh', 'confidence': 0.5, 'louder_db': 3.0}],
         picture_strips=StripsWithCloseups())
    request = planner._http_client.payloads[0]
    assert 'SOUND REACTIONS IN THIS PART' in texts_in(request) and images_in(request) == 0


def test_the_judge_hears_what_was_heard_in_each_clip(monkeypatch):
    planner = planner_answering(monkeypatch, sees=False, clip_judge=True, clips=[clip(10, 40), clip(100, 130), clip(200, 230)])
    plan(planner, 300, max_clips=2, sound_reactions=[{'at_seconds': 112, 'kind': 'laugh', 'confidence': 0.62, 'louder_db': 4.0}])
    judge = [p for p in planner._http_client.payloads if is_judge(p)][0]
    text = judge['messages'][1]['content']
    assert 'Heard (a sound model\'s guesses): laugh at 12s (0.62)' in text
    assert text.count('Heard (') == 1
    assert 'sounds a sound model heard' in judge['messages'][0]['content']
    # Without reactions the judge's request is as before.
    plain = clip_judge.messages([(30, '[0.0 - 30.0] a')])
    assert 'Heard' not in plain[1]['content'] and 'sound model' not in plain[0]['content']


@needs_ffmpeg
def test_a_real_close_up_and_strips_making_room(tmp_path):
    from clip_engine.services.picture_strips import StripMaker
    video = make_video(tmp_path / 'v.mp4', '0.1*sin(2*PI*440*t)', seconds=120)
    maker = StripMaker(video, str(tmp_path / 'work'), duration=120)
    close = asyncio.run(maker.moment_strip(60, 8, 10))
    assert close['frames'] == 9 and close['start'] == pytest.approx(52) and close['end'] == pytest.approx(70)
    assert decode(base64.b64decode(close['base64'])).shape == (600, 960, 3)
    assert len(asyncio.run(maker.strips(0, 120 * 30, max_strips=2))) <= 2


def test_a_clip_job_listens_when_the_switch_is_on_and_tells_the_picker(monkeypatch, tmp_path):
    from clip_engine.services import ai_clipping_pipeline as pipeline_module
    from clip_engine.services.ai_clipping_pipeline import ClippingJobRequest, JobStatus
    from tests.test_plan_boundaries import _pipeline_fixture

    pipeline, tr, _context, _transcribed, _rendered = _pipeline_fixture(monkeypatch, tmp_path, jev_enabled=False)
    run = job_runner(monkeypatch, pipeline, pipeline_module, tr, listening=True)
    result = asyncio.run(pipeline.process_video(ClippingJobRequest(video_url=str(tmp_path / 'source.mp4'), job_id='sound-on',
                                                                   max_clips=3, auto_clip_count=False)))
    assert result.status == JobStatus.COMPLETED, result.error
    assert 'SOUND REACTIONS IN THIS PART' in json.dumps(run.picking[0])
    assert run.listened == [(None, None)]
    saved = tmp_path / 'out' / 'sound-on' / 'sound_reactions.json'
    report = json.loads(saved.read_text(encoding='utf-8'))
    assert report['requested'] == [None, None] and report['video_bytes'] == 3
    # The listening step shows, with how far it has got.
    assert any('Listening for reactions in the sound' in step for step in run.steps)
    # Continued in the same folder: the saved scan is reused.
    asyncio.run(pipeline.process_video(ClippingJobRequest(video_url=str(tmp_path / 'source.mp4'), job_id='sound-on',
                                                          max_clips=3, auto_clip_count=False)))
    assert run.listened == [(None, None)]


def test_a_clip_job_with_listening_off_never_listens(monkeypatch, tmp_path):
    from clip_engine.services import ai_clipping_pipeline as pipeline_module
    from clip_engine.services.ai_clipping_pipeline import ClippingJobRequest, JobStatus
    from tests.test_plan_boundaries import _pipeline_fixture

    pipeline, tr, _context, _transcribed, _rendered = _pipeline_fixture(monkeypatch, tmp_path, jev_enabled=False)
    run = job_runner(monkeypatch, pipeline, pipeline_module, tr, listening=False)
    result = asyncio.run(pipeline.process_video(ClippingJobRequest(video_url=str(tmp_path / 'source.mp4'), job_id='sound-off',
                                                                   max_clips=3, auto_clip_count=False)))
    assert result.status == JobStatus.COMPLETED, result.error
    assert run.listened == [] and 'SOUND REACTIONS' not in json.dumps(run.picking[0])
    assert not (tmp_path / 'out' / 'sound-off' / 'sound_reactions.json').exists()


def test_a_range_job_listens_to_its_range_and_jev_a_margin_around_it(monkeypatch, tmp_path):
    from clip_engine.services import ai_clipping_pipeline as pipeline_module
    from clip_engine.services.ai_clipping_pipeline import ClippingJobRequest
    from tests.test_plan_boundaries import _pipeline_fixture

    pipeline, tr, _context, _transcribed, _rendered = _pipeline_fixture(monkeypatch, tmp_path, jev_enabled=False)
    run = job_runner(monkeypatch, pipeline, pipeline_module, tr, listening=True)
    start, end = tr[20].start_time_ms / 1000, tr[80].end_time_ms / 1000
    asyncio.run(pipeline._listen('ranged', ClippingJobRequest(video_url='x', job_id='ranged', start_time_seconds=start, end_time_seconds=end),
                                 str(tmp_path / 'source.mp4'), 700.0, False))
    asyncio.run(pipeline._listen('jev', ClippingJobRequest(video_url='x', job_id='jev', start_time_seconds=400.0, end_time_seconds=500.0),
                                 str(tmp_path / 'source.mp4'), 700.0, True))
    assert run.listened == [(start, end), (100.0, 800.0)]


def job_runner(monkeypatch, pipeline, pipeline_module, tr, listening):
    from types import SimpleNamespace
    from tests.test_plan_boundaries import clip as boundary_clip, completion as boundary_completion, shown

    monkeypatch.setattr(pipeline.settings, 'listen_for_reactions', listening)
    run = SimpleNamespace(listened=[], picking=[], steps=[])
    # A source file of 3 bytes, so a saved scan can be matched to it by size.
    with open(os.path.join(os.path.dirname(pipeline.settings.local_output_dir), 'source.mp4'), 'wb') as file:
        file.write(b'mp4')

    def fake_scan(video, duration, start=None, end=None, model=None, progress=None):
        run.listened.append((start, end))
        if progress:
            progress(60.0)
        return {'status': 'checked', 'model': 'CED-Mini', 'seconds': int(duration), 'start_seconds': 0.0,
                'reactions': [{'at_seconds': 60, 'kind': 'laugh', 'confidence': 0.55, 'louder_db': 7.0}]}

    monkeypatch.setattr(pipeline_module, 'listen_for_reactions', fake_scan)
    real_update = pipeline._update_progress

    def record(job_id, status, percent, message, *args, **kwargs):
        run.steps.append(message)
        return real_update(job_id, status, percent, message, *args, **kwargs)

    monkeypatch.setattr(pipeline, '_update_progress', record)

    async def call(model, messages, fallback_models=None, response_format=None):
        usage = {'prompt_tokens': 10, 'completion_tokens': 10, 'total_tokens': 20, 'cost': 0.001}
        name = (response_format or {}).get('json_schema', {}).get('name')
        if name == 'clip_set_check':
            return {'choices': [{'message': {'content': json.dumps({'same_incident': [], 'retitle': []})}, 'finish_reason': 'stop'}]}, usage
        if name == 'clip_length_repair':
            return {'choices': [{'message': {'content': json.dumps({'repairs': []})}, 'finish_reason': 'stop'}]}, usage
        if name == 'clip_judgment':
            return {'choices': [{'message': {'content': judge_answer({'messages': messages})}, 'finish_reason': 'stop'}], 'model': model}, usage
        run.picking.append(messages)
        one = boundary_clip(shown(tr[5].start_time_ms), shown(tr[10].end_time_ms))
        one['scores'] = {k: 8 for k in one['scores']}
        return {**boundary_completion([one]), 'model': model}, usage

    monkeypatch.setattr(pipeline.intelligence_planner, '_call_openrouter', call)
    return run


def test_the_engine_listens_by_default_and_reads_the_switch(monkeypatch):
    from clip_engine.config import Settings
    monkeypatch.delenv('LISTEN_FOR_REACTIONS', raising=False)
    assert Settings(_env_file=None).listen_for_reactions is True
    monkeypatch.setenv('LISTEN_FOR_REACTIONS', 'false')
    assert Settings(_env_file=None).listen_for_reactions is False


def test_a_job_continued_in_a_new_folder_uses_the_earlier_scan_and_keeps_a_copy(monkeypatch, tmp_path):
    """BUG-316: Continue starts a new folder, so the scan was never found and the whole video was listened to again."""
    from clip_engine.services import ai_clipping_pipeline as pipeline_module
    from clip_engine.services.ai_clipping_pipeline import ClippingJobRequest
    from tests.test_plan_boundaries import _pipeline_fixture

    pipeline, tr, _context, _transcribed, _rendered = _pipeline_fixture(monkeypatch, tmp_path, jev_enabled=False)
    run = job_runner(monkeypatch, pipeline, pipeline_module, tr, listening=True)
    source = tmp_path / 'source.mp4'

    def listen(job_id, earlier=None, **span):
        resume = {'resume_transcript_path': str(tmp_path / 'out' / earlier / 'transcript.json')} if earlier else {}
        return asyncio.run(pipeline._listen(job_id, ClippingJobRequest(video_url='x', job_id=job_id, **resume, **span), str(source), 700.0, False))

    first = listen('first')
    assert len(run.listened) == 1
    assert listen('second', earlier='first') == first and len(run.listened) == 1
    # Its own copy serves the next Continue, even when the first folder is gone.
    (tmp_path / 'out' / 'first' / 'sound_reactions.json').unlink()
    assert listen('third', earlier='second') == first and len(run.listened) == 1
    # Another part of the video, or another file, is listened to.
    listen('fourth', earlier='third', start_time_seconds=10.0, end_time_seconds=300.0)
    assert len(run.listened) == 2
    source.write_bytes(b'other video')
    listen('fifth', earlier='third')
    assert len(run.listened) == 3
