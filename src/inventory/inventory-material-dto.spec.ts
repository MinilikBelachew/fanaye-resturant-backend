import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateMaterialDto, UpdateMaterialDto } from './dto/inventory.dto';

describe('material category DTO validation', () => {
  it('should accept frontend and catalog material categories including TRAYS', () => {
    for (const category of [
      'CUTLERY',
      'CROCKERY',
      'GLASSWARE',
      'TRAYS',
      'WARMERS_CARRIERS',
      'CONTAINERS',
      'TRAYS_CARRIERS',
      'OTHER',
    ]) {
      const createDto = plainToInstance(CreateMaterialDto, {
        name: 'Test Item',
        category,
      });
      const updateDto = plainToInstance(UpdateMaterialDto, { category });
      expect(validateSync(createDto)).toHaveLength(0);
      expect(validateSync(updateDto)).toHaveLength(0);
    }
  });
});
