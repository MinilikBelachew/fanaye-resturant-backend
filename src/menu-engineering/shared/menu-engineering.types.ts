import {
  MenuEngineeringBucketDto,
  MenuEngineeringGranularity,
} from '../dto/menu-engineering.dto';

export interface SaleRow {
  menuItemId: string;
  quantity: number;
  revenue: number;
  businessDate: Date;
}

export interface IngredientCostHistory {
  latest: number | null;
  previous: number | null;
}

export interface TrendBuckets {
  buckets: MenuEngineeringBucketDto[];
  granularity: MenuEngineeringGranularity;
  bucketCount: number;
  indexOf: (date: Date) => number;
}
