"""Transactional receipts for source formation, including empty results."""

import sqlalchemy as sa
from alembic import op

revision = "0007_formation_receipts"
down_revision = "0006_batch_retry_safety"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "excluded_experience_sources",
        sa.Column("source_event_id", sa.String(180), primary_key=True),
    )
    op.create_table(
        "formation_receipts",
        sa.Column(
            "client_id", sa.String(36), sa.ForeignKey("client_credentials.id"), primary_key=True
        ),
        sa.Column("operation_id", sa.String(36), primary_key=True),
        sa.Column("source_event_id", sa.String(180), nullable=False),
        sa.Column("formation_revision", sa.Integer(), nullable=False),
        sa.Column("digest", sa.String(64), nullable=False),
        sa.Column("outputs", sa.JSON(), nullable=False),
        sa.Column("excluded", sa.Boolean(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.UniqueConstraint(
            "client_id",
            "source_event_id",
            "formation_revision",
            name="uq_formation_source_revision",
        ),
    )


def downgrade():
    op.drop_table("formation_receipts")
    op.drop_table("excluded_experience_sources")
