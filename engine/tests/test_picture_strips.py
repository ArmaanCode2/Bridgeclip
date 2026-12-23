"""Pictures in clip picking and judging (docs/CLIP_PICKING_PLAN.md Phase 2): strips of 3 x 3 timed frames
for every picking request and one per candidate for the judge, whenever the model can read images."""
import asyncio
import base64
import json
import re

import cv2
import numpy as np
import pytest

from clip_engine.services import clip_judge
from clip_engine.services import picture_strips as strips
from clip_engine.services import visual_clip_sampling
from clip_engine.services.intelligence_planner import PICTURES_RULE
from tests.test_clip_selection import RoutingClient, no_sleep, plan  # noqa: F401 (fixture)
from tests.test_planner import clip, completion, make_planner


def decode(data: bytes) -> np.ndarray:
    return cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)


def test_frames_every_30_seconds_nine_to_a_strip_and_never_more_than_12_strips():
    groups = strips.strip_times(0, 25 * 60)
    assert [len(g) for g in groups] == [9, 9, 9, 9, 9, 5]
    flat = [t for g in groups for t in g]
    assert flat[0] == pytest.approx(15) and flat[1] - flat[0] == pytest.approx(30)
    # Three hours would need 360 frames: they're spaced out to 108 (12 strips).
    long = strips.strip_times(0, 3 * 3600)
    assert len(long) == strips.MAX_STRIPS_PER_REQUEST and sum(len(g) for g in long) == 108
    assert strips.strip_times(100, 100) == [] and strips.strip_times(100, 50) == []
    # A clip's frames reach its opening and its last beat (half a second in from each end).
    clip_times = strips.clip_strip_times(60, 90)
    assert len(clip_times) == 9 and clip_times[0] == pytest.approx(60.5) and clip_times[-1] == pytest.approx(89.5)


def test_a_strip_is_one_960_by_600_picture_with_each_time_in_seconds_above_its_frame():
    wide = np.full((288, 512, 3), 200, dtype=np.uint8)
    tall = np.full((512, 288, 3), 120, dtype=np.uint8)
    times = [3600 + 30 * i for i in range(9)]
    image = decode(strips.compose([wide, tall, None, wide, wide, wide, wide, wide, wide], times))
    assert image.shape == (600, 960, 3)
    for index in range(9):
        row, column = divmod(index, 3)
        top, left = row * 200, column * 320
        # The time is in the band above the frame (white text on black)...
        band = image[top:top + 20, left:left + 120]
        assert band.max() > 200 and band.min() < 40
    # ...so the frame's own top-left corner, where a facecam usually is, stays the frame's.
    assert image[20 + 5, 5].min() > 150
    # A tall frame keeps its shape (black either side); a frame that couldn't be read says so.
    assert image[20 + 90, 320 + 20].max() < 30 and image[20 + 90, 320 + 160].max() > 100
    missing = image[20:200, 640:960]
    assert missing.max() > 100 and missing.mean() < 40
    # Fewer than nine frames make fewer rows.
    assert decode(strips.compose([wide] * 5, times[:5])).shape == (400, 960, 3)
    # Seconds, as the transcript and the answers use them.
    assert strips.clock(3725.4) == '3725s' and strips.clock(-1) == '0s'


@pytest.fixture
def fake_frames(monkeypatch, tmp_path):
    """A frame sampler that writes small pictures, as the engine's own does with ffmpeg."""
    asked = []

    async def sample(video_path, folder, timestamps):
        import os
        os.makedirs(folder, exist_ok=True)
        asked.append(list(timestamps))
        made = []
        for index, at in enumerate(timestamps):
            path = os.path.join(folder, f'frame_{index:03d}.jpg')
            cv2.imwrite(path, np.full((288, 512, 3), 90, dtype=np.uint8))
            made.append(visual_clip_sampling.VisionFrame(timestamp_ms=round(at * 1000), file_path=path, width=512, height=0))
        return made

    monkeypatch.setattr(visual_clip_sampling, 'sample_frames_at', sample)
    return asked


def test_the_maker_samples_each_part_once_and_never_fails_a_plan(fake_frames, monkeypatch, tmp_path):
    maker = strips.StripMaker(str(tmp_path / 'video.mp4'), str(tmp_path), duration=900)
    made = asyncio.run(maker.strips(0, 600))
    assert len(made) == 3 and len(fake_frames) == 1 and len(fake_frames[0]) == 20
    assert decode(base64.b64decode(made[0]['base64'])).shape == (600, 960, 3)
    # Every strip of the part has the part's own spacing, also a short last one.
    assert made[0]['mime_type'] == 'image/jpeg' and all(s['spacing'] == pytest.approx(30) for s in made)
    one = asyncio.run(maker.clip_strip(100, 130))
    assert one['frames'] == 9 and one['start'] == pytest.approx(100.5) and one['end'] == pytest.approx(129.5)
    # Times stay inside the video: nothing is sampled past its end.
    asyncio.run(maker.strips(800, 1000))
    assert max(fake_frames[-1]) < 900

    async def broken(*_args):
        raise OSError('ffmpeg is missing')

    monkeypatch.setattr(visual_clip_sampling, 'sample_frames_at', broken)
    assert asyncio.run(maker.strips(0, 600)) == [] and asyncio.run(maker.clip_strip(100, 130)) is None


class FakeStrips:
    """Stands in for StripMaker: one tiny picture per strip, and a note of what was asked."""

    def __init__(self):
        self.parts, self.clips = [], []
        self.picture = base64.b64encode(strips.compose([np.zeros((180, 320, 3), dtype=np.uint8)], [0])).decode()

    async def strips(self, start, end, max_strips=12):
        self.parts.append((start, end))
        return [{'base64': self.picture, 'mime_type': 'image/jpeg', 'start': start, 'end': min(end, start + 240), 'frames': 9, 'spacing': 30.0}]

    async def clip_strip(self, start, end):
        self.clips.append((start, end))
        return {'base64': self.picture, 'mime_type': 'image/jpeg', 'start': start, 'end': end, 'frames': 9, 'spacing': (end - start) / 8}


def images_in(payload) -> int:
    content = payload['messages'][1]['content']
    return sum(1 for part in content if isinstance(part, dict) and part.get('type') == 'image_url') if isinstance(content, list) else 0


def texts_in(payload) -> str:
    content = payload['messages'][1]['content']
    return content if isinstance(content, str) else '\n'.join(part.get('text', '') for part in content if part.get('type') == 'text')


def is_judge(payload) -> bool:
    return payload['response_format']['json_schema']['name'] == 'clip_judgment'


def judge_answer(payload) -> str:
    count = int(re.search(r'1 to (\d+)', texts_in(payload)).group(1))
    return json.dumps({'judgments': [{'clip': n, 'reason': 'ok', **dict(zip(clip_judge.DIMENSIONS, [7] * 5))} for n in range(1, count + 1)]})


PLANNED = {'insights': 'Stream', 'clips': [clip(10, 40), clip(100, 130), clip(200, 230)]}


def planner_with_strips(monkeypatch, sees_images=True, **settings):
    planner = make_planner(**settings)
    planner._http_client = RoutingClient(lambda p: (200, completion(judge_answer(p) if is_judge(p) else json.dumps(PLANNED))))
    monkeypatch.setattr(planner, 'sees_images', lambda: sees_images)
    return planner


def test_every_picking_request_sees_its_part_when_the_model_can_read_images(monkeypatch):
    planner = planner_with_strips(monkeypatch)
    made = FakeStrips()
    plan(planner, 300, max_clips=2, picture_strips=made)
    request = [p for p in planner._http_client.payloads if not is_judge(p)][0]
    assert images_in(request) == 1
    assert PICTURES_RULE.strip() in request['messages'][0]['content']
    assert 'PICTURE STRIPS of this part' in texts_in(request) and 'Frames 0s to 240s:' in texts_in(request)
    assert 'transcript and frames' in texts_in(request)
    assert made.parts == [(0.0, 300.0)]


def test_a_model_that_cannot_read_images_gets_no_pictures(monkeypatch):
    planner = planner_with_strips(monkeypatch, sees_images=False)
    made = FakeStrips()
    plan(planner, 300, max_clips=2, picture_strips=made)
    assert all(images_in(p) == 0 for p in planner._http_client.payloads)
    assert made.parts == [] and made.clips == []
    assert not any('PICTURE STRIPS' in json.dumps(p) for p in planner._http_client.payloads)


def test_the_judge_sees_one_picture_per_candidate(monkeypatch):
    planner = planner_with_strips(monkeypatch, clip_judge=True)
    made = FakeStrips()
    plan(planner, 300, max_clips=2, picture_strips=made)
    judge = [p for p in planner._http_client.payloads if is_judge(p)]
    assert len(judge) == 1 and images_in(judge[0]) == 3
    # Each clip's own span, after its end was moved to the end of its sentence.
    assert [start for start, _ in sorted(made.clips)] == [10.0, 100.0, 200.0]
    assert all(end - start >= 30 for start, end in made.clips)
    assert 'transcript and frames' in judge[0]['messages'][0]['content']
    assert 'CLIP 1 frames:' in texts_in(judge[0])
    # Without pictures the judge's request is as before: one text message.
    plain = planner_with_strips(monkeypatch, clip_judge=True, sees_images=False)
    plan(plain, 300, max_clips=2, picture_strips=FakeStrips())
    plain_judge = [p for p in plain._http_client.payloads if is_judge(p)][0]
    assert isinstance(plain_judge['messages'][1]['content'], str)
    assert 'frames' not in plain_judge['messages'][0]['content'].split('Score each clip only from its own transcript')[1][:20]


def test_a_chat_moment_check_sends_its_own_frames_not_strips(monkeypatch):
    planner = planner_with_strips(monkeypatch)
    made = FakeStrips()
    plan(planner, 300, max_clips=1, picture_strips=made, chat_moment={'reaction_at_seconds': 120, 'estimated_moment_seconds': [100, 125],
                                                                     'people_typing': 30, 'usually_typing': 5, 'reaction_kind': 'funny',
                                                                     'common_words': [], 'sample_messages': [], 'existing_clips_seconds': [], 'titles_in_use': []},
         start_time_seconds=60, end_time_seconds=150)
    assert made.parts == []


def test_pictures_reach_the_claude_plan_as_image_blocks():
    from clip_engine.services import claude_plan
    parts = claude_plan._parts([{'type': 'text', 'text': 'Frames 0s to 240s:'},
                                {'type': 'image_url', 'image_url': {'url': 'data:image/jpeg;base64,QUJD'}}])
    assert parts[1] == {'type': 'image', 'source': {'type': 'base64', 'media_type': 'image/jpeg', 'data': 'QUJD'}}


@pytest.mark.parametrize('sees', [True, False])
def test_a_clip_job_sends_pictures_only_when_the_model_can_read_them(monkeypatch, tmp_path, sees):
    from clip_engine.services import ai_clipping_pipeline as pipeline_module
    from clip_engine.services.ai_clipping_pipeline import ClippingJobRequest, JobStatus
    from tests.test_plan_boundaries import _pipeline_fixture, clip as boundary_clip, completion as boundary_completion, shown

    pipeline, tr, _context, _transcribed, rendered = _pipeline_fixture(monkeypatch, tmp_path, jev_enabled=False)
    monkeypatch.setattr(pipeline.intelligence_planner, 'sees_images', lambda: sees)
    made = []
    monkeypatch.setattr(pipeline_module, 'StripMaker', lambda video, work, duration=None: made.append((video, work, duration)) or FakeStrips())
    picking = []

    async def call(model, messages, fallback_models=None, response_format=None):
        usage = {'prompt_tokens': 10, 'completion_tokens': 10, 'total_tokens': 20, 'cost': 0.001}
        name = (response_format or {}).get('json_schema', {}).get('name')
        if name == 'clip_set_check':
            return {'choices': [{'message': {'content': json.dumps({'same_incident': [], 'retitle': []})}, 'finish_reason': 'stop'}]}, usage
        if name == 'clip_length_repair':
            return {'choices': [{'message': {'content': json.dumps({'repairs': []})}, 'finish_reason': 'stop'}]}, usage
        if name == 'clip_judgment':
            return {'choices': [{'message': {'content': judge_answer({'messages': messages})}, 'finish_reason': 'stop'}], 'model': model}, usage
        picking.append(messages)
        one = boundary_clip(shown(tr[5].start_time_ms), shown(tr[10].end_time_ms))
        one['scores'] = {k: 8 for k in one['scores']}
        return {**boundary_completion([one]), 'model': model}, usage

    monkeypatch.setattr(pipeline.intelligence_planner, '_call_openrouter', call)
    result = asyncio.run(pipeline.process_video(ClippingJobRequest(video_url=str(tmp_path / 'source.mp4'), job_id=f'pictures-{sees}',
                                                                   max_clips=3, auto_clip_count=False)))
    assert result.status == JobStatus.COMPLETED, result.error
    images = sum(1 for part in picking[0][1]['content'] if isinstance(part, dict) and part.get('type') == 'image_url')
    assert images == (1 if sees else 0)
    assert len(made) == (1 if sees else 0)


def test_a_silence_between_parts_is_split_between_them_and_a_clip_there_is_kept(monkeypatch):
    from clip_engine.services.transcription_service import TranscriptionResult, TranscriptSegment, TranscriptWord

    def seg(t):
        return TranscriptSegment(t * 1000, t * 1000 + 4500, f'word{t} end.', words=[
            TranscriptWord(f'word{t}', t * 1000, t * 1000 + 2000), TranscriptWord('end.', t * 1000 + 2000, t * 1000 + 4500)])

    # Speech for 20 minutes, 30 minutes of quiet gameplay, speech again: two parts with the silence between.
    lines = [seg(t) for t in list(range(0, 1200, 5)) + list(range(3000, 4200, 5))]
    planner = make_planner()
    quiet_clip = clip(2400, 2440)

    def answer(payload):
        if is_judge(payload):
            return 200, completion(judge_answer(payload))
        # Each part offers the silent moment the pictures showed.
        return 200, completion(json.dumps({'insights': 'x', 'clips': [quiet_clip]}))

    planner._http_client = RoutingClient(answer)
    monkeypatch.setattr(planner, 'sees_images', lambda: True)
    made = FakeStrips()
    result = asyncio.run(planner.plan_clips(TranscriptionResult(segments=lines, full_text=''), video_metadata=type('M', (), {'duration_seconds': 4200})(),
                                            max_clips=4, auto_clip_count=False, min_duration_seconds=15, max_duration_seconds=60,
                                            picture_strips=made))
    # The silence (1199.5 to 3000 s) is split at its middle: no second of it is shown twice.
    assert made.parts == [(0.0, pytest.approx(2099.75)), (pytest.approx(2099.75), 4200.0)]
    # The part that was shown the moment keeps the clip it found there.
    assert any(c.start_time_ms == 2_400_000 for c in result.segments)


def test_the_second_discovery_pass_gets_no_strips_and_jev_with_a_range_sees_the_range(monkeypatch):
    planner = planner_with_strips(monkeypatch)
    made = FakeStrips()
    plan(planner, 600, max_clips=2, picture_strips=made, discovery_feedback={'search_intervals': [[100_000, 200_000]], 'previous_candidates': []})
    assert made.parts == []
    ranged = planner_with_strips(monkeypatch)
    made = FakeStrips()
    plan(ranged, 600, max_clips=2, picture_strips=made, jev_enabled=True, start_time_seconds=200, end_time_seconds=320)
    assert made.parts == [(200, 320)]


class RefusingClient(RoutingClient):
    """A provider that refuses any request carrying an image (400), as a text-only endpoint does."""

    def __init__(self):
        def answer(payload):
            if any(isinstance(part, dict) and part.get('type') == 'image_url'
                   for message in payload['messages'] if isinstance(message['content'], list) for part in message['content']):
                return 400, {'error': {'message': 'this model does not take images'}}
            return 200, completion(judge_answer(payload) if is_judge(payload) else json.dumps(PLANNED))
        super().__init__(answer)


def test_a_provider_that_refuses_pictures_gets_the_request_again_without_them(monkeypatch):
    planner = make_planner(clip_judge=True)
    planner._http_client = RefusingClient()
    monkeypatch.setattr(planner, 'sees_images', lambda: True)
    made = FakeStrips()
    result = plan(planner, 300, max_clips=2, picture_strips=made)
    # The plan still has clips, picked from the transcript; the judge then sent no pictures either.
    assert len(result.segments) == 2
    assert 'refused the pictures' in result.insights
    assert made.clips == []
    assert images_in(planner._http_client.payloads[-1]) == 0


def test_a_candidate_without_a_picture_says_so_and_its_batch_is_judged_like_the_others():
    messages = clip_judge.messages([(30, '[0.0 - 30.0] a'), (40, '[0.0 - 40.0] b')], strips=[None, None])
    assert 'transcript and frames' in messages[0]['content']
    assert 'CLIP 1 frames: none could be made' in '\n'.join(part.get('text', '') for part in messages[1]['content'])
    plain = clip_judge.messages([(30, '[0.0 - 30.0] a')])
    assert isinstance(plain[1]['content'], str) and 'frames' not in plain[0]['content'].split('own transcript')[1][:5]


def test_one_sampling_runs_at_a_time(monkeypatch, tmp_path):
    running, peak = [0], [0]

    async def sample(video_path, folder, timestamps):
        running[0] += 1
        peak[0] = max(peak[0], running[0])
        await asyncio.sleep(0.01)
        running[0] -= 1
        return []

    monkeypatch.setattr(visual_clip_sampling, 'sample_frames_at', sample)
    maker = strips.StripMaker(str(tmp_path / 'v.mp4'), str(tmp_path))

    async def both():
        await asyncio.gather(maker.strips(0, 600), maker.strips(600, 1200), maker.clip_strip(10, 40))

    asyncio.run(both())
    # The engine's sampler runs 4 ffmpeg at once; two samplings at once would run 8.
    assert peak[0] == 1


def test_the_planner_loads_without_opencv(monkeypatch):
    import importlib
    import sys
    monkeypatch.setitem(sys.modules, 'cv2', None)
    module = importlib.reload(strips)
    try:
        assert module.clock(61) == '61s'
        assert module.strip_times(0, 60)
    finally:
        monkeypatch.delitem(sys.modules, 'cv2')
        importlib.reload(strips)


def test_real_frames_from_a_small_video(tmp_path):
    import os
    import shutil
    import subprocess
    ffmpeg = shutil.which('ffmpeg')
    if not ffmpeg:
        pytest.skip('needs ffmpeg on PATH (engine-bin)')
    video = tmp_path / 'small.mp4'
    subprocess.run([ffmpeg, '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=95:size=640x360:rate=5',
                    '-pix_fmt', 'yuv420p', '-y', str(video)], check=True)
    maker = strips.StripMaker(str(video), str(tmp_path / 'work'), duration=95)
    made = asyncio.run(maker.strips(0, 95))
    assert len(made) == 1 and made[0]['frames'] == 4
    image = decode(base64.b64decode(made[0]['base64']))
    # Four real frames (the test pattern is bright and coloured), none of them "no frame".
    for index in range(4):
        row, column = divmod(index, 3)
        frame = image[row * 200 + 20:row * 200 + 200, column * 320:column * 320 + 320]
        assert frame.mean() > 60
    assert os.path.isdir(tmp_path / 'work' / 'picture_strips')


def test_pictures_refused_for_one_part_never_crash_another_that_is_still_making_its_own(monkeypatch):
    # BUG-282: part two waited for a close-up while part one's refusal took the picture maker away.
    from clip_engine.services.transcription_service import TranscriptionResult, TranscriptSegment, TranscriptWord
    lines = [TranscriptSegment(t * 1000, t * 1000 + 4500, f'word{t} end.', words=[
        TranscriptWord(f'word{t}', t * 1000, t * 1000 + 2000), TranscriptWord('end.', t * 1000 + 2000, t * 1000 + 4500)]) for t in range(0, 4200, 5)]
    planner = make_planner()
    refused = asyncio.Event()

    class SlowCloseUps(FakeStrips):
        async def moment_strip(self, at, before, after):
            await asyncio.wait_for(refused.wait(), 5)
            for _ in range(20):  # until the refusal has been dealt with
                await asyncio.sleep(0)
            return {'base64': self.picture, 'mime_type': 'image/jpeg', 'start': at - before, 'end': at + after, 'frames': 9, 'spacing': 1.0}

    def answer(payload):
        if is_judge(payload):
            return 200, completion(judge_answer(payload))
        if images_in(payload):
            refused.set()
            return 400, {'error': {'message': 'This model does not support image input'}}
        return 200, completion(json.dumps({'insights': 'x', 'clips': [clip(10, 40), clip(4000, 4040)]}))

    planner._http_client = RoutingClient(answer)
    monkeypatch.setattr(planner, 'sees_images', lambda: True)
    result = asyncio.run(planner.plan_clips(
        TranscriptionResult(segments=lines, full_text=''), video_metadata=type('M', (), {'duration_seconds': 4200})(),
        max_clips=4, auto_clip_count=False, min_duration_seconds=15, max_duration_seconds=60, picture_strips=SlowCloseUps(),
        sound_reactions=[{'at_seconds': 4000, 'kind': 'laugh', 'confidence': 0.9, 'louder_db': 1.0}]))
    assert refused.is_set() and result.segments
