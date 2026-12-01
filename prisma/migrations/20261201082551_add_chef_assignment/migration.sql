-- AlterTable
ALTER TABLE "branch_settings" ADD COLUMN     "chef_assignment_enabled" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "order_items" ADD COLUMN     "assigned_chef_membership_id" UUID,
ADD COLUMN     "chef_assigned_at" TIMESTAMPTZ(6),
ADD COLUMN     "chef_assigned_by_membership_id" UUID;

-- CreateIndex
CREATE INDEX "ix_order_items__chef_report" ON "order_items"("tenant_id", "branch_id", "assigned_chef_membership_id", "confirmed_at");

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_assigned_chef_membership_id_fkey" FOREIGN KEY ("assigned_chef_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "order_items" ADD CONSTRAINT "order_items_chef_assigned_by_membership_id_fkey" FOREIGN KEY ("chef_assigned_by_membership_id") REFERENCES "tenant_staff_memberships"("id") ON DELETE SET NULL ON UPDATE CASCADE;
