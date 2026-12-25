import { BadRequestException } from '@nestjs/common';
import { SqlValidatorService } from './sql-validator.service';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

describe('SqlValidatorService', () => {
  const validator = new SqlValidatorService();

  it('should accept a tenant-filtered join and cap LIMIT', () => {
    const sql = validator.validateAndSanitize(
      `SELECT bl.item_name_snapshot, SUM(bl.quantity) AS total_sold
       FROM bill_lines bl
       JOIN bills b ON b.id = bl.bill_id
       WHERE b.tenant_id = '${TENANT}' AND bl.tenant_id = '${TENANT}'
       GROUP BY bl.item_name_snapshot
       LIMIT 250`,
      TENANT,
    );
    expect(sql).toMatch(/LIMIT 100/i);
  });

  it('should accept the prompt example when every joined table is tenant-filtered', () => {
    expect(() =>
      validator.validateAndSanitize(
        `SELECT bl.item_name_snapshot, SUM(bl.quantity) AS total_sold, SUM(bl.line_total) AS total_revenue, b.status
         FROM bill_lines bl JOIN bills b ON b.id = bl.bill_id
         WHERE b.tenant_id = '${TENANT}' AND bl.tenant_id = '${TENANT}' AND b.status IN ('PAID', 'CLOSED', 'GENERATED', 'PAYMENT_PENDING')
         GROUP BY bl.item_name_snapshot, b.status
         LIMIT 20`,
        TENANT,
      ),
    ).not.toThrow();
  });

  it('should accept a CTE whose inner query is tenant-filtered', () => {
    const sql = validator.validateAndSanitize(
      `WITH paid AS (
         SELECT id FROM bills WHERE tenant_id = '${TENANT}'
       )
       SELECT id FROM paid`,
      TENANT,
    );
    expect(sql).toMatch(/LIMIT 100/i);
  });

  it('should accept the current restaurant row on tenants', () => {
    expect(() =>
      validator.validateAndSanitize(
        `SELECT display_name FROM tenants WHERE id = '${TENANT}'`,
        TENANT,
      ),
    ).not.toThrow();
  });

  it('should reject a query that only mentions the tenant id', () => {
    expect(() =>
      validator.validateAndSanitize(
        `SELECT total_amount FROM bills WHERE '${TENANT}' = '${TENANT}'`,
        TENANT,
      ),
    ).toThrow(BadRequestException);
  });

  it('should reject a query with no tenant filter', () => {
    expect(() =>
      validator.validateAndSanitize(`SELECT total_amount FROM bills`, TENANT),
    ).toThrow(BadRequestException);
  });

  it('should reject a tenant filter opened by OR', () => {
    expect(() =>
      validator.validateAndSanitize(
        `SELECT total_amount FROM bills WHERE tenant_id = '${TENANT}' OR 1 = 1`,
        TENANT,
      ),
    ).toThrow(BadRequestException);
  });

  it('should reject another restaurant id', () => {
    expect(() =>
      validator.validateAndSanitize(
        `SELECT total_amount FROM bills WHERE tenant_id = '${OTHER}'`,
        TENANT,
      ),
    ).toThrow(BadRequestException);
  });

  it('should reject UNION', () => {
    expect(() =>
      validator.validateAndSanitize(
        `SELECT id FROM bills WHERE tenant_id = '${TENANT}' UNION SELECT id FROM bills`,
        TENANT,
      ),
    ).toThrow(BadRequestException);
  });

  it('should reject restricted tables', () => {
    expect(() =>
      validator.validateAndSanitize(
        `SELECT id FROM user_credentials WHERE '${TENANT}' = '${TENANT}'`,
        TENANT,
      ),
    ).toThrow(BadRequestException);
  });

  it('should reject comments', () => {
    expect(() =>
      validator.validateAndSanitize(
        `SELECT id FROM bills WHERE tenant_id = '${TENANT}' -- hide`,
        TENANT,
      ),
    ).toThrow(BadRequestException);
  });

  it('should reject catalog functions', () => {
    expect(() =>
      validator.validateAndSanitize(
        `SELECT pg_sleep(1) FROM bills WHERE tenant_id = '${TENANT}'`,
        TENANT,
      ),
    ).toThrow(BadRequestException);
  });

  it('should reject SELECT * on branch settings', () => {
    expect(() =>
      validator.validateAndSanitize(
        `SELECT * FROM branch_settings WHERE tenant_id = '${TENANT}'`,
        TENANT,
      ),
    ).toThrow(BadRequestException);
  });
});
