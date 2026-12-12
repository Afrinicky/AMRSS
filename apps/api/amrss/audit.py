"""Audit trail writing.

SDD 10.2 requires a full trail for a defined list of actions. Two properties
matter more than the field list: the trail is append-only, with no update or
delete path in application code; and it records the actor's label and role at the
time of the action, so it stays legible after a user is renamed or deactivated.
"""

import uuid
from enum import StrEnum
from typing import Any

from sqlalchemy.orm import Session

from amrss.models import AuditLog
from amrss.security.scope import Principal


class AuditAction(StrEnum):
    """The SDD 10.2 event list, as a closed vocabulary.

    A closed enum rather than free-text strings: a typo in a log action is
    invisible until the day an auditor searches for the events it should have
    matched and finds none.
    """

    LOGIN_SUCCEEDED = "login.succeeded"
    LOGIN_FAILED = "login.failed"
    LOGOUT = "logout"

    UPLOAD_SUBMITTED = "upload.submitted"
    UPLOAD_REJECTED = "upload.rejected"
    UPLOAD_ACCEPTED = "upload.accepted"
    UPLOAD_HELD = "upload.held"
    UPLOAD_QUARANTINED = "upload.quarantined"
    UPLOAD_RETRACTED = "upload.retracted"

    QC_ATTESTATION_SUBMITTED = "qc.attestation_submitted"
    EQA_RECORD_SUBMITTED = "qc.eqa_submitted"
    QC_GATING_CHANGED = "qc.gating_changed"

    FACILITY_ENROLLED = "facility.enrolled"
    FACILITY_STATUS_CHANGED = "facility.status_changed"

    #: A laboratory proposing a correction to its own register entry, and the
    #: administrator who ruled on it. Kept as three events rather than one with
    #: an outcome field, because the question an auditor asks is usually
    #: "what was refused, and by whom" — and that is a search, not a filter.
    FACILITY_CHANGE_REQUESTED = "facility.change_requested"
    FACILITY_CHANGE_APPROVED = "facility.change_approved"
    FACILITY_CHANGE_REJECTED = "facility.change_rejected"

    #: An enrollment code — the short string that tells a fresh installation
    #: which facility it is — being issued, used, refused or withdrawn.
    #:
    #: Redemption is the one event in this vocabulary with no authenticated
    #: actor, because a machine learning which laboratory it is necessarily
    #: happens before anybody signs in. The trail records the address it came
    #: from instead, which is what makes a code used from somewhere unexpected
    #: visible after the fact. REFUSED is kept separate from REDEEMED on
    #: purpose: a real code presented after it stopped working is either a
    #: laboratory reading a stale email or somebody trying a code they should
    #: not hold, and those are worth being able to search for apart.
    ENROLLMENT_CODE_ISSUED = "enrollment.code_issued"
    ENROLLMENT_CODE_REDEEMED = "enrollment.code_redeemed"
    ENROLLMENT_CODE_REFUSED = "enrollment.code_refused"
    ENROLLMENT_CODE_REVOKED = "enrollment.code_revoked"
    #: Irreversible removal of a facility and everything it submitted, or of the
    #: whole surveillance dataset to start a block over. Recorded with the row
    #: counts it removed; the trail itself is never part of what is deleted.
    FACILITY_DELETED = "facility.deleted"
    DATA_RESET = "data.reset"
    BLOCK_CREATED = "block.created"
    BLOCK_UPDATED = "block.updated"

    DICTIONARY_UPDATED = "dictionary.updated"
    MAPPING_REVIEWED = "mapping.reviewed"
    METHODOLOGY_VERSION_CREATED = "methodology.version_created"
    #: A breakpoint table was loaded, or stored measurements were interpreted
    #: against one. Both change what published antibiograms say — the first for
    #: everything computed afterwards, the second by rewriting stored results —
    #: so both need a name and a timestamp against them.
    BREAKPOINTS_IMPORTED = "breakpoints.imported"
    RESULTS_INTERPRETED = "results.interpreted"
    ALERT_LIST_CONFIGURED = "alert.list_configured"
    #: A platform setting was changed. Recorded with the value in force before
    #: and after, not with the stored row — the first edit is almost always
    #: against no row at all, and an entry reading "before: nothing" would be
    #: true about the table and useless to whoever is reading the trail.
    SETTING_CHANGED = "setting.changed"
    #: A data header was added to the platform's registry, changed, retired or
    #: removed. Recorded with the properties that moved, because the one that
    #: matters to an auditor — whether a header's values now leave the
    #: laboratory — is otherwise indistinguishable from a relabelling.
    DATA_HEADER_CHANGED = "data_header.changed"

    SIGNAL_ACKNOWLEDGED = "signal.acknowledged"
    REPORT_GENERATED = "report.generated"

    USER_CREATED = "user.created"
    USER_UPDATED = "user.updated"
    USER_DEACTIVATED = "user.deactivated"
    USER_DELETED = "user.deleted"
    PERMISSION_CHANGED = "user.permission_changed"

    #: Irreversible removal of a district or an empty regional block. Deleting a
    #: facility with data is FACILITY_DELETED; these two are the geography above it.
    DISTRICT_DELETED = "district.deleted"
    BLOCK_DELETED = "block.deleted"


def record(
    db: Session,
    *,
    action: AuditAction,
    entity: str,
    entity_id: str | uuid.UUID | None = None,
    principal: Principal | None = None,
    actor_label: str | None = None,
    before: dict[str, Any] | None = None,
    after: dict[str, Any] | None = None,
    source_ip: str | None = None,
    user_agent: str | None = None,
    note: str | None = None,
) -> AuditLog:
    """Append one audit entry to the caller's transaction.

    Deliberately not committed here. The entry shares the transaction of the
    change it describes, so a rolled-back action cannot leave a log line claiming
    it happened — and an action cannot commit without its log line.

    A failed login has no authenticated principal, hence ``actor_label``.
    """
    entry = AuditLog(
        actor_id=principal.user_id if principal else None,
        actor_label=actor_label or (principal.label if principal else "anonymous"),
        actor_role=principal.role.value if principal else None,
        action=action.value,
        entity=entity,
        entity_id=str(entity_id) if entity_id is not None else None,
        before_state=before,
        after_state=after,
        source_ip=source_ip,
        user_agent=user_agent,
        note=note,
    )
    db.add(entry)
    return entry
