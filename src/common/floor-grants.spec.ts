import {
  actorMayAssignTables,
  actorMayManageFloor,
  type FloorGrants,
} from './floor-grants';

const grantsOff: FloorGrants = {
  cashierMayAssignTables: false,
  supervisorMayAssignTables: false,
  supervisorMayManageFloor: false,
};

const grantsOn: FloorGrants = {
  cashierMayAssignTables: true,
  supervisorMayAssignTables: true,
  supervisorMayManageFloor: true,
};

describe('floor grants', () => {
  describe('actorMayAssignTables', () => {
    it('should allows manager-class roles even when grants are off', () => {
      expect(actorMayAssignTables('MANAGER', grantsOff)).toBe(true);
      expect(actorMayAssignTables('OWNER_ADMIN', grantsOff)).toBe(true);
      expect(actorMayAssignTables('FNB_MANAGER', grantsOff)).toBe(true);
    });

    it('should blocks supervisor and cashier when assign grant is off', () => {
      expect(actorMayAssignTables('SUPERVISOR', grantsOff)).toBe(false);
      expect(actorMayAssignTables('CASHIER', grantsOff)).toBe(false);
      expect(actorMayAssignTables('WAITER', grantsOff)).toBe(false);
    });

    it('should allows supervisor and cashier when assign grant is on', () => {
      expect(actorMayAssignTables('SUPERVISOR', grantsOn)).toBe(true);
      expect(actorMayAssignTables('CASHIER', grantsOn)).toBe(true);
      expect(actorMayAssignTables('WAITER', grantsOn)).toBe(false);
    });

    it('should allows only cashier when only cashier grant is on', () => {
      const grants = { ...grantsOff, cashierMayAssignTables: true };
      expect(actorMayAssignTables('CASHIER', grants)).toBe(true);
      expect(actorMayAssignTables('SUPERVISOR', grants)).toBe(false);
    });
  });

  describe('actorMayManageFloor', () => {
    it('should allows manager-class roles even when floor grant is off', () => {
      expect(actorMayManageFloor('MANAGER', grantsOff)).toBe(true);
      expect(actorMayManageFloor('OWNER_ADMIN', grantsOff)).toBe(true);
    });

    it('should blocks supervisor when floor grant is off', () => {
      expect(actorMayManageFloor('SUPERVISOR', grantsOff)).toBe(false);
      expect(actorMayManageFloor('CASHIER', grantsOn)).toBe(false);
    });

    it('should allows supervisor when floor grant is on', () => {
      expect(actorMayManageFloor('SUPERVISOR', grantsOn)).toBe(true);
    });
  });
});
