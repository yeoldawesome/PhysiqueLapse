"""Alignment runs before the abs / sleeves / face checks; automatic groups frame at 100%."""

from sqlalchemy import text
from sqlmodel import Session

from app import db
from app.models import Alignment, Photo, PoseCategory, Setting
from app.services import classify


class _Runner:
    def __init__(self):
        self.queued = []

    def enqueue(self, type_, params=None, **kw):
        self.queued.append(type_)


def _patch(monkeypatch):
    r = _Runner()
    monkeypatch.setattr("app.jobs.runner", lambda: r)
    monkeypatch.setattr("app.services.clip_backend.available", lambda: True)
    monkeypatch.setattr("app.services.people.models_available", lambda: False)
    return r


def test_checks_wait_for_alignment_in_a_chain(monkeypatch):
    r = _patch(monkeypatch)
    classify._queue_abs_check({"chain": [{"type": "align_photos", "params": {}}]})
    assert r.queued == []
    classify._queue_abs_check({"chain": [{"type": "group_poses"}, {"type": "align_photos"}]})
    assert r.queued == []
    classify._queue_abs_check({})  # nothing to align next (or the align job itself): check now
    assert r.queued == ["detect_abs", "detect_sleeves", "detect_faces"]


def test_align_job_queues_checks_when_done(session, monkeypatch):
    from app.services import align

    r = _patch(monkeypatch)

    class Ctx:
        def session(self):
            return Session(db.engine())

        def progress(self, *a):
            pass

        def check_cancelled(self):
            pass

    align.job_align(Ctx(), {})
    assert r.queued == ["detect_abs", "detect_sleeves", "detect_faces"]


def test_migration_resets_25_percent_groups(data_dir):
    with Session(db.engine()) as s:
        auto = PoseCategory(name="Group 1", framing_zoom=0.25)
        builtin = PoseCategory(name="Rule", rule_key="x", framing_zoom=0.25)
        custom = PoseCategory(name="Group 2", framing_zoom=0.5)
        s.add_all([auto, builtin, custom])
        s.flush()
        ph = Photo(sha256="m13", original_path="originals/a.jpg", original_filename="a.jpg", ext=".jpg", pose_category_id=auto.id)
        s.add(ph)
        s.flush()
        s.add(Alignment(photo_id=ph.id, pose_category_id=auto.id, stale=False))
        row = s.get(Setting, "schema_version")
        row.value = {"v": 12}
        s.add(row)
        s.commit()
        ids = (auto.id, builtin.id, custom.id)
    db.reset_engine_for_tests(data_dir)
    db.init_db()
    with Session(db.engine()) as s:
        zooms = [s.exec(text(f"SELECT framing_zoom FROM pose_categories WHERE id={i}")).one()[0] for i in ids]
        assert zooms == [1.0, 0.25, 0.5]
        assert s.exec(text("SELECT stale FROM alignments")).one()[0] == 1
