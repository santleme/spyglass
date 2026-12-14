"""Input validation and frame selection. CPU only: nothing here needs a GPU."""

import functools
import json
import os
import re
import shutil
import subprocess
import tempfile
from bisect import bisect_right
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from PIL import Image, ImageChops, ImageStat

IMAGE_EXT = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}
VIDEO_EXT = {".mp4", ".mov", ".mkv", ".webm", ".avi"}
MAX_SIDE = 8192
MAX_IMAGE_BYTES = 50 * 1024**2
MAX_VIDEO_BYTES = 2 * 1024**3
MAX_VIDEO_SECONDS = 2 * 3600
# The one stream that is measured, indexed and extracted: the first video, cover art aside. Left to itself,
# ffmpeg decodes the largest one, whose frames and size limits nobody checked.
STREAM = "V:0"
BATCH = 2000  # samples per decode pass: the select expression has to fit in one command line argument


# Containers only: playlist formats would let an uploaded file make ffmpeg read other files.
CONTAINERS = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi"


class InputError(ValueError):
    pass


def collect(paths):
    """Expand files and directories into a sorted list of supported media."""
    found = []
    for path in map(Path, paths):
        if path.is_dir():
            found += sorted(p for p in path.rglob("*") if p.is_file() and not p.name.startswith(".") and p.suffix.lower() in IMAGE_EXT | VIDEO_EXT)
        elif path.is_file() and path.suffix.lower() in IMAGE_EXT | VIDEO_EXT:
            found.append(path)
        else:
            raise InputError(f"not a supported image, video or directory: {path}")
    if not found:
        raise InputError("no supported media found")
    return found


def check_image(path):
    if path.stat().st_size > MAX_IMAGE_BYTES:
        raise InputError(f"image larger than {MAX_IMAGE_BYTES} bytes")
    try:
        with Image.open(path) as image:
            image.verify()
        with Image.open(path) as image:
            width, height = image.size
    except Exception as error:
        raise InputError(f"unreadable image: {error}") from error
    if max(width, height) > MAX_SIDE:
        raise InputError(f"image side above {MAX_SIDE}px")


def probe_video(path):
    """(duration in seconds, frames per second); raises if this is not a readable video within limits."""
    if path.stat().st_size > MAX_VIDEO_BYTES:
        raise InputError(f"video larger than {MAX_VIDEO_BYTES} bytes")
    result = subprocess.run(
        ["ffprobe", "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", CONTAINERS, "-select_streams", STREAM,
         "-show_entries", "stream=width,height,avg_frame_rate:format=duration", "-of", "json", str(path.resolve())],
        capture_output=True, text=True, timeout=60)
    try:
        data = json.loads(result.stdout)
        stream, duration = data["streams"][0], float(data["format"]["duration"])
    except (ValueError, KeyError, IndexError) as error:
        raise InputError(f"unreadable video: {result.stderr.strip()[:200]}") from error
    if not 0 < duration <= MAX_VIDEO_SECONDS:
        raise InputError(f"video duration {duration:.0f}s outside 0-{MAX_VIDEO_SECONDS}s")
    if max(stream["width"], stream["height"]) > MAX_SIDE:
        raise InputError(f"video side above {MAX_SIDE}px")
    try:
        numerator, denominator = map(int, stream["avg_frame_rate"].split("/"))
        fps = numerator / denominator
    except (KeyError, ValueError, ZeroDivisionError):
        fps = 0
    return duration, fps if 0 < fps <= 1000 else 30.0


def sample_times(duration, max_frames, interval=None):
    """Timestamps at the centre of equal slices. An interval that would not fit max_frames is widened, so the
    whole video is covered rather than only its beginning."""
    wanted = max_frames if interval is None else max(1, int(duration / interval))
    count = min(max_frames, wanted)
    step = interval if interval is not None and wanted <= max_frames and interval <= duration else duration / count
    return [round((i + 0.5) * step, 3) for i in range(count)]


def decode_threads():
    """Threads one ffmpeg decode may use: every core by default, as ffmpeg would choose for itself.

    Named so a host can hand the CPU to something else with SPYGLASS_FFMPEG_THREADS; 0 or
    empty leaves ffmpeg's own choice in place. Decoding is CPU bound while the GPU runs the
    model, so the two proceed at once: the pipeline decodes frames ahead while inference runs.
    """
    raw = os.environ.get("SPYGLASS_FFMPEG_THREADS", "").strip()
    return int(raw) if raw.isdigit() and int(raw) > 0 else os.cpu_count()


@functools.lru_cache(maxsize=1)
def fps_mode_option():
    """The option that keeps one output file per selected frame, spelled for this ffmpeg.

    -vsync became -fps_mode in 5.1 (5.0 does not have it) and ffmpeg 9 removed the old name, and an
    unknown option fails the whole command. Asked of the binary, once: version banners of git and
    distribution builds do not all say which release they are.
    """
    text = subprocess.run(["ffmpeg", "-hide_banner", "-h", "full"], capture_output=True, text=True,
                          errors="replace", timeout=20).stdout
    return ("-fps_mode" if re.search(r"^-fps_mode\b", text, re.MULTILINE) else "-vsync", "passthrough")


def hardware_decoder():
    """The value for ffmpeg's -hwaccel, before -i, or None to leave it out.

    Software decoding is the default: asking for hardware is worth it where the machine
    has a decoder (it keeps decode off the CPU the model uses), but `-hwaccel auto` does
    not degrade gracefully -- where the device libraries are absent it probes vaapi and
    aborts the process (libva-drm.so.2 assertion, SIGABRT) instead of falling back, so it
    cannot be the default. SPYGLASS_FFMPEG_HW=auto (or cuda/vaapi/qsv) opts in;
    SPYGLASS_FFMPEG_HW=0 (or "software", "none", "false", "no") states the default.
    """
    raw = os.environ.get("SPYGLASS_FFMPEG_HW", "").strip().lower()
    if raw in ("", "0", "software", "none", "false", "no"):
        return None
    return "auto" if raw in ("1", "true", "yes", "on") else raw


def extract(video, seconds, target, threads=None):
    """Seek to one timestamp and write the frame on screen there."""
    decoder = hardware_decoder()
    return subprocess.run(
        ["ffmpeg", "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", CONTAINERS,
         *(["-threads", str(threads)] if threads else ()), *(["-hwaccel", decoder] if decoder else ()),
         "-ss", str(seconds), "-i", str(video.resolve()),
         "-map", f"0:{STREAM}", "-frames:v", "1", "-q:v", "2", "-y", str(target)],
        capture_output=True, text=True, timeout=120).returncode == 0 and target.exists()


def _decoded_times(video, start):
    """Presentation times of the frames the decoder returns from the keyframe before `start` to the end."""
    result = subprocess.run(
        ["ffprobe", "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", CONTAINERS, "-select_streams", STREAM,
         "-read_intervals", f"{start:.6f}", "-show_entries", "frame=pts_time,pkt_pts_time", "-of", "json", str(video.resolve())],
        capture_output=True, text=True, timeout=600)
    shown = (f.get("pts_time", f.get("pkt_pts_time")) for f in json.loads(result.stdout)["frames"])  # 4.x: pkt_
    return [float(t) for t in shown if t is not None]


def frame_times(video, fps):
    """(presentation time of every frame in order, on the clock of ffmpeg's -ss and select; is it AVI;
    when the last frame leaves the screen).

    Read from the packets; only a tail flagged as discarded is decoded. AVI stores only decoding times. Sorted, they are still the
    times at which the frames are shown, including the slots a recorder left empty when it dropped frames.
    """
    result = subprocess.run(
        ["ffprobe", "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", CONTAINERS, "-select_streams", STREAM,
         "-show_entries", "packet=pts_time,dts_time,duration_time,flags:stream=start_time,duration:stream_tags=DURATION"\
         ":format=start_time,format_name", "-of", "json", str(video.resolve())],
        capture_output=True, text=True, timeout=600)
    try:
        data = json.loads(result.stdout)
        avi = data["format"]["format_name"] == "avi"
        clock = "dts_time" if avi else "pts_time"
        usable = [p for p in data["packets"] if clock in p]
        shown = [p for p in usable if "D" not in p.get("flags", "")]  # D: decoded but never shown
        # A D packet after the last shown one is normally outside what the file says to play (an edit list
        # that trims the end). Some muxers (ffmpeg 4.x among them) also flag a final frame that is on screen,
        # so ask the decoder which of those it returns.
        last = max((float(p[clock]) for p in shown), default=float("-inf"))
        tail = [p for p in usable if "D" in p.get("flags", "") and float(p[clock]) > last]
        if tail and not avi:
            decoded = _decoded_times(video, min(float(p[clock]) for p in tail))
            shown += [p for p in tail if any(abs(float(p[clock]) - t) < 1e-5 for t in decoded)]
        packets = sorted((float(p[clock]), float(p.get("duration_time", 0))) for p in shown)
        times = [t for t, _ in packets]
        start = times[0] if avi and times else float(data["format"].get("start_time", 0))
    except (ValueError, KeyError) as error:
        raise InputError(f"unreadable video: {result.stderr.strip()[:200]}") from error
    if not times:
        raise InputError("unreadable video: no frame timestamps")
    # A last frame can stay up far longer than the others. Its packet or the stream says for how long, and
    # which of the two is filled in depends on the container.
    end = times[-1] + (packets[-1][1] or 1 / fps)
    stream = (data.get("streams") or [{}])[0]
    try:
        if "duration" in stream:
            end = max(end, float(stream.get("start_time", 0)) + float(stream["duration"]))
        else:  # Matroska: a tag like 00:00:03.000000000
            hours, minutes, seconds = stream["tags"]["DURATION"].split(":")
            end = max(end, int(hours) * 3600 + int(minutes) * 60 + float(seconds))
    except (KeyError, ValueError):
        pass
    return [t - start for t in times], avi, end - start


def shown_at(frames, seconds):
    """Time of the frame on screen at `seconds`: the last one that has started."""
    return frames[max(0, bisect_right(frames, seconds + 1e-6) - 1)]


def one_sample_per_frame(shown, times, spread):
    """The sample times to use so that no frame is exported, and charged, twice.

    A frame that stays up catches several samples. With `spread`, each spare one moves to the frame nearest
    to it in time that is not taken yet, so there are still len(times) images (len(times) must not exceed
    len(shown)); otherwise the spares are dropped, keeping to the times that were asked for.
    """
    chosen, spares = {}, []
    for seconds in times:
        index = max(0, bisect_right(shown, seconds + 1e-6) - 1)
        if index in chosen:
            spares.append(seconds)
        else:
            chosen[index] = seconds
    if spread:
        free = [i for i in range(len(shown)) if i not in chosen]
        starts = [shown[i] for i in free]
        spares = spares[:len(free)]  # more samples than free frames: the rest would be copies
        for seconds in spares:
            at = bisect_right(starts, seconds)
            if at == len(starts) or (at and seconds - starts[at - 1] <= starts[at] - seconds):
                at -= 1
            # Labelled with the frame's own start, not rounded to milliseconds: frames can be closer than that.
            chosen[free.pop(at)] = round(starts.pop(at), 6)
    return [chosen[index] for index in sorted(chosen)]


def _lookup(values, low, high):
    """values[selected_n] as an ffmpeg expression: a binary search, so each decoded frame costs O(log n)."""
    if high - low == 1:
        return values[low]
    middle = (low + high) // 2
    return f"if(lt(selected_n\\,{middle})\\,{_lookup(values, low, middle)}\\,{_lookup(values, middle, high)})"


def _extract_single_pass(video, wanted, targets, duration, by_index=False):
    """Decode the video once per BATCH samples, keeping the frames named by `wanted` (ascending, repeats allowed).

    `wanted` holds start times, the same frames a seek would return, or with by_index positions in decoding
    output, for AVI, whose decoded timestamps cannot be trusted. (The fps filter is not used: it resamples and
    can repeat or shift frames; one eq() term per sample measured 39 s.) Returns False without keeping partial
    output when a frame is missing.
    """
    unique = sorted(set(wanted))
    # One output file per unique frame, numbered from 0, in the targets' directory. The
    # caller's own names are written at the end (a frame two samples share is copied), so
    # they need not be numbered the way ffmpeg numbers its output.
    pattern = str(targets[0].with_name(targets[0].name.rsplit("_", 1)[0] + "_%06d.jpg"))
    written = [Path(pattern % k) for k in range(len(unique))]
    workers = ["-threads", str(decode_threads())] if decode_threads() else []
    # -hwaccel comes before -i: it asks the decoder, not the encoder (where it would be ignored).
    decoder = hardware_decoder()
    hardware = ["-hwaccel", decoder] if decoder else []
    for first in range(0, len(unique), BATCH):
        batch = unique[first:first + BATCH]
        if by_index:
            expression = f"st(0\\,{_lookup([str(n) for n in batch], 0, len(batch))});eq(n\\,ld(0))"
            filters = f"select='{expression}'"
        else:
            # 10 us of slack absorbs printing precision; frames are much further apart than that.
            table = _lookup([f"{t - 0.00001:.6f}" for t in batch], 0, len(batch))
            expression = f"st(0\\,{table});gte(t\\,ld(0))*(isnan(prev_pts)+lt(prev_pts*TB\\,ld(0)))"
            filters = f"select='{expression}'"
        result = subprocess.run(
            ["ffmpeg", "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", CONTAINERS,
             *hardware, *workers, "-i", str(video.resolve()), "-map", f"0:{STREAM}",
             # One output tick per selected frame. On the video's own clock, frames that are close together
             # (or, in AVI, under one per second) can land on the same tick and be dropped.
             "-vf", f"{filters},settb=1,setpts=N", *fps_mode_option(), "-enc_time_base", "1",
             "-frames:v", str(len(batch)), "-q:v", "2", "-start_number", str(first), "-y", pattern],
            capture_output=True, text=True, timeout=min(1500, max(180, 2 * duration)))
        if result.returncode != 0 or not all(target.exists() for target in written[first:first + len(batch)]):
            for target in written:
                target.unlink(missing_ok=True)
            return False
    # Several samples can fall on one frame; each sample gets the file of the frame it lands on.
    # Back to front, so no source is overwritten before it has been copied.
    for index in range(len(wanted) - 1, -1, -1):
        source = written[bisect_right(unique, wanted[index]) - 1]
        if source != targets[index]:
            shutil.copyfile(source, targets[index])
    keep = set(targets)
    for path in written:
        if path not in keep:  # the last sample on a frame may be the file ffmpeg wrote itself
            path.unlink(missing_ok=True)
    return True


def extract_frames(video, times, targets, duration, fps):
    """Extract the frame on screen at each timestamp; returns one success flag per timestamp, in order.

    A single decode pass wins unless the sampling is so sparse that decoding the whole video costs
    more than seeking: at the measured rates (parallel seeks ~0.045 s/frame, single-pass decode
    ~4,400 fps at 720p) the crossover is roughly 200 video frames per sampled frame. Measured
    2026-12-13 on Modal (L4 container, 600 s 720p30, 500 frames): single pass ~4 s, against
    172.7 s for one seek per frame and 37.2 s for 16 parallel seeks. AVI never seeks, because
    seeking in it can land on the wrong frame: if its decode pass fails, the frames are reported failed.
    """
    frames, avi, _ = frame_times(video, fps)
    starts = [shown_at(frames, seconds) for seconds in times]
    if avi or (len(times) >= 8 and duration * fps <= 200 * len(times)):
        wanted = [bisect_right(frames, start) - 1 for start in starts] if avi else starts
        try:
            if _extract_single_pass(video, wanted, targets, duration, avi):
                return [True] * len(times)
        except subprocess.TimeoutExpired:
            for target in targets:
                target.unlink(missing_ok=True)
        if avi:
            return [False] * len(times)
    # Eight processes share the machine, so each decoder gets a small slice of the threads a
    # single-pass decode uses; more would only make them fight for cores.
    threads = max(1, decode_threads() // 8)
    with ThreadPoolExecutor(min(8, len(times))) as pool:
        return list(pool.map(
            lambda pair: extract(video, f"{max(0, pair[0] - 0.00001):.6f}", pair[1], threads),
            zip(starts, targets)))


def thumbnail(path):
    with Image.open(path) as image:
        return image.convert("L").resize((64, 64))


def near_duplicate(a, b, threshold):
    """Mean absolute grey-level difference of two 64x64 thumbnails, 0-255."""
    return ImageStat.Stat(ImageChops.difference(a, b)).mean[0] < threshold


def select(paths, max_frames, interval=None, dedup=None):
    """Yield (image_path, source_name, source_index, timestamp) and collect failures and skips.

    Returns (frames, failures, duplicates_removed, workdir). Keep workdir alive while using frames.
    """
    workdir = tempfile.TemporaryDirectory(prefix="spyglass-")
    frames, failures, duplicates = [], [], 0
    media = collect(paths)
    videos = [p for p in media if p.suffix.lower() in VIDEO_EXT]
    images = len(media) - len(videos)
    per_video = max(1, (max_frames - images) // len(videos)) if videos else 0
    for source_index, source in enumerate(media):
        if len(frames) >= max_frames:
            failures.append({"source": source.name, "error": "skipped: max_frames reached"})
            continue
        try:
            if source.suffix.lower() in IMAGE_EXT:
                check_image(source)
                frames.append((source, source.name, source_index, None))
                continue
            last = None
            duration, fps = probe_video(source)
            # Sample only the span that has pictures: audio can start earlier or run longer than the video, and
            # samples out there would be copies of the first or last frame.
            shown, _, end = frame_times(source, fps)
            shown = sorted(set(shown))
            start = max(0, shown[0])
            duration = round(min(duration, end) - start, 4)  # timestamps are printed rounded: 0.999999 is 1
            # Never ask for more frames than the video has: the extra ones would be copies, and be charged.
            wanted = min(per_video, max_frames - len(frames), len(shown))
            times = [round(start + t, 3) for t in sample_times(duration, wanted, interval)]
            times = one_sample_per_frame(shown, times, spread=interval is None)
            targets = [Path(workdir.name) / f"{source_index:05d}_{i:06d}.jpg" for i in range(len(times))]
            extracted = extract_frames(source, times, targets, start + duration, fps)
            for seconds, target, ok in zip(times, targets, extracted):
                if not ok:
                    failures.append({"source": source.name, "timestamp": seconds, "error": "frame extraction failed"})
                    continue
                if dedup is not None:
                    current = thumbnail(target)
                    if last is not None and near_duplicate(last, current, dedup):
                        duplicates += 1
                        continue
                    last = current
                frames.append((target, source.name, source_index, seconds))
        except (InputError, OSError, subprocess.TimeoutExpired) as error:
            failures.append({"source": source.name, "error": str(error)})
    return frames, failures, duplicates, workdir
