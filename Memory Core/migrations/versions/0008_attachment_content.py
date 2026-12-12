"""Keep attachment data in the same transactional backup as its owning version."""

import sqlalchemy as sa
from alembic import op

revision = "0008_attachment_content"
down_revision = "0007_formation_receipts"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "attachment_blobs",
        sa.Column("digest", sa.String(64), primary_key=True),
        sa.Column("content", sa.LargeBinary(), nullable=False),
    )
    op.add_column("attachments", sa.Column("revision_no", sa.Integer(), nullable=True))
    op.create_index(
        "uq_attachment_revision_hash",
        "attachments",
        ["record_id", "revision_no", "content_hash"],
        unique=True,
    )


def downgrade() -> None:
    if op.get_bind().execute(sa.text("SELECT 1 FROM attachment_blobs LIMIT 1")).first():
        raise RuntimeError("Refuse downgrade with saved attachment content")
    op.drop_index("uq_attachment_revision_hash", table_name="attachments")
    op.drop_column("attachments", "revision_no")
    op.drop_table("attachment_blobs")
