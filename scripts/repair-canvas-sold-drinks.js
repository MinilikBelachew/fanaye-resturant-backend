/**
 * Canvas-only inventory repair.
 *
 * 1. Beer / Arada sales that deducted a whole case are put back to bottles.
 * 2. 1L Water rows written while the unit was still bottles are divided by 6
 *    so they become packs.
 *
 * Bills and payments are not changed.
 *
 * Dry run:
 *   node scripts/repair-canvas-sold-drinks.js
 * Apply:
 *   node scripts/repair-canvas-sold-drinks.js --apply
 * Preview revert:
 *   node scripts/repair-canvas-sold-drinks.js --revert
 * Apply revert:
 *   node scripts/repair-canvas-sold-drinks.js --revert --apply
 */

const fs = require("fs");
const path = require("path");
const { PrismaClient, Prisma } = require("@prisma/client");

const CANVAS_TENANT_ID = "cd303b01-d29c-414f-b6d7-e88b368bf253";
const REPAIR_NOTE_PREFIX = "canvas-sold-repair:v1";
const TARGET_INGREDIENTS = ["Beer", "Arada"];
const WATER_NAME = "1Lwater";
const WATER_PIECE_UNIT = "1l water piece";
const WATER_PACK_UNIT = "1lwater pack";
const WATER_BOTTLES_PER_PACK = 6;
const OVER_DEPLETE_GAP = 0.01;
const UNDO_FILE = path.join(__dirname, "canvas-inventory-repair-undo.json");

const BUILT_IN_UNIT_FACTORS = {
  kg: { family: "mass", toBase: 1 },
  g: { family: "mass", toBase: 0.001 },
  L: { family: "volume", toBase: 1 },
  ml: { family: "volume", toBase: 0.001 },
  pcs: { family: "count", toBase: 1 },
  dozen: { family: "count", toBase: 12 },
  pack6: { family: "count", toBase: 6 },
  pack12: { family: "count", toBase: 12 },
  crate12: { family: "count", toBase: 12 },
  crate20: { family: "count", toBase: 20 },
  crate24: { family: "count", toBase: 24 },
};

const prisma = new PrismaClient();

function roundQty(n) {
  return Math.round(n * 10000) / 10000;
}

function num(value) {
  return Number(value ?? 0);
}

function convertQtyUsingPairs(qty, fromUnit, baseUnit, pairs) {
  if (fromUnit == null || fromUnit === "") return qty;
  if (fromUnit === baseUnit) return qty;

  const visited = new Set([baseUnit]);
  const queue = [{ unit: baseUnit, factorToBase: 1 }];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current.unit === fromUnit) return qty * current.factorToBase;

    const builtInCurrent = BUILT_IN_UNIT_FACTORS[current.unit];
    if (builtInCurrent) {
      for (const [neighbor, entry] of Object.entries(BUILT_IN_UNIT_FACTORS)) {
        if (entry.family !== builtInCurrent.family || visited.has(neighbor)) {
          continue;
        }
        const ratio = entry.toBase / builtInCurrent.toBase;
        visited.add(neighbor);
        queue.push({
          unit: neighbor,
          factorToBase: current.factorToBase * ratio,
        });
      }
    }

    for (const pair of pairs) {
      const factor = Number(pair.factor);
      if (!(factor > 0)) continue;
      if (pair.toUnit === current.unit && !visited.has(pair.fromUnit)) {
        visited.add(pair.fromUnit);
        queue.push({
          unit: pair.fromUnit,
          factorToBase: current.factorToBase * factor,
        });
      }
      if (pair.fromUnit === current.unit && !visited.has(pair.toUnit)) {
        visited.add(pair.toUnit);
        queue.push({
          unit: pair.toUnit,
          factorToBase: current.factorToBase / factor,
        });
      }
    }
  }

  return null;
}

function parseArgs(argv) {
  return {
    apply: argv.includes("--apply"),
    revert: argv.includes("--revert"),
  };
}

function repairNote(itemName, soldQty, keptQty, unit) {
  return `${REPAIR_NOTE_PREFIX} ${itemName} x${soldQty}: keep ${keptQty} ${unit}, return extra case qty`.slice(
    0,
    255,
  );
}

async function loadCanvasTenant() {
  const tenant = await prisma.tenant.findUnique({
    where: { id: CANVAS_TENANT_ID },
    select: { id: true, displayName: true },
  });
  if (!tenant) {
    throw new Error(
      "Canvas tenant was not found in this database. Point DATABASE_URL at the live Canvas server, then run again.",
    );
  }
  if (!/canvas/i.test(tenant.displayName || "")) {
    throw new Error(
      `Tenant ${tenant.id} is "${tenant.displayName}", not Canvas. Script stopped.`,
    );
  }
  return tenant;
}

async function buildRepairPlan(tenantId) {
  const ingredients = await prisma.inventoryIngredient.findMany({
    where: { tenantId, name: { in: TARGET_INGREDIENTS } },
    select: { id: true, name: true, unit: true, unitCost: true },
  });
  if (ingredients.length === 0) {
    throw new Error("Canvas Beer/Arada ingredients were not found.");
  }

  const ingredientIds = ingredients.map((row) => row.id);
  const ingredientById = new Map(ingredients.map((row) => [row.id, row]));

  const [pairs, recipeLines, ledger, locations, balances] = await Promise.all([
    prisma.inventoryUnitConversion.findMany({
      where: { tenantId, status: "ACTIVE" },
      select: { fromUnit: true, toUnit: true, factor: true },
    }),
    prisma.menuItemRecipeLine.findMany({
      where: { tenantId, ingredientId: { in: ingredientIds } },
      select: {
        menuItemId: true,
        ingredientId: true,
        quantityPerServing: true,
        unit: true,
      },
    }),
    prisma.inventoryLedgerEntry.findMany({
      where: {
        tenantId,
        ingredientId: { in: ingredientIds },
        entryType: { in: ["SALE_DEPLETE", "REVERSAL", "COUNT_ADJUST"] },
      },
      orderBy: { createdAt: "asc" },
    }),
    prisma.inventoryLocation.findMany({
      where: { tenantId },
      select: { id: true, name: true },
    }),
    prisma.inventoryStockBalance.findMany({
      where: { tenantId, ingredientId: { in: ingredientIds } },
      select: {
        locationId: true,
        ingredientId: true,
        onHandQty: true,
      },
    }),
  ]);

  const orderItemIds = [
    ...new Set(ledger.map((row) => row.orderItemId).filter(Boolean)),
  ];
  const orderItems = orderItemIds.length
    ? await prisma.orderItem.findMany({
        where: { tenantId, id: { in: orderItemIds } },
        select: {
          id: true,
          menuItemId: true,
          itemNameSnapshot: true,
          quantity: true,
          state: true,
          createdAt: true,
        },
      })
    : [];

  const orderById = new Map(orderItems.map((row) => [row.id, row]));
  const locationById = new Map(locations.map((row) => [row.id, row.name]));
  const recipeByKey = new Map(
    recipeLines.map((row) => [`${row.menuItemId}:${row.ingredientId}`, row]),
  );

  const saleRows = ledger.filter(
    (row) =>
      row.entryType === "SALE_DEPLETE" &&
      row.orderItemId &&
      !String(row.note || "").startsWith(REPAIR_NOTE_PREFIX),
  );

  const firstWrongAt = saleRows
    .filter((row) => Math.abs(num(row.quantityDelta)) >= 0.5)
    .map((row) => row.createdAt)
    .sort((a, b) => a - b)[0];

  const laterCounts = ledger.filter(
    (row) =>
      row.entryType === "COUNT_ADJUST" &&
      firstWrongAt &&
      row.createdAt > firstWrongAt,
  );

  const groups = new Map();
  for (const row of ledger) {
    if (!row.orderItemId) continue;
    if (row.entryType !== "SALE_DEPLETE" && row.entryType !== "REVERSAL") {
      continue;
    }
    const key = `${row.orderItemId}:${row.ingredientId}:${row.locationId || ""}`;
    if (!groups.has(key)) {
      groups.set(key, {
        orderItemId: row.orderItemId,
        ingredientId: row.ingredientId,
        locationId: row.locationId,
        branchId: row.branchId,
        netDelta: 0,
        firstSaleAt: row.createdAt,
        alreadyRepaired: false,
      });
    }
    const group = groups.get(key);
    group.netDelta += num(row.quantityDelta);
    if (row.createdAt < group.firstSaleAt) group.firstSaleAt = row.createdAt;
    if (String(row.note || "").startsWith(REPAIR_NOTE_PREFIX)) {
      group.alreadyRepaired = true;
    }
  }

  const repairs = [];

  for (const group of groups.values()) {
    const orderItem = orderById.get(group.orderItemId);
    const ingredient = ingredientById.get(group.ingredientId);
    if (!orderItem || !ingredient) continue;

    const netDepleted = roundQty(-group.netDelta);
    if (netDepleted <= 0 || group.alreadyRepaired) continue;

    const recipe = recipeByKey.get(
      `${orderItem.menuItemId}:${group.ingredientId}`,
    );
    if (!recipe) continue;

    const typedUnit = recipe.unit || ingredient.unit;
    const perServing = convertQtyUsingPairs(
      num(recipe.quantityPerServing),
      typedUnit,
      ingredient.unit,
      pairs,
    );
    if (perServing == null) {
      throw new Error(
        `Cannot convert ${typedUnit} to ${ingredient.unit} for ${orderItem.itemNameSnapshot}. Fix the conversion first.`,
      );
    }

    const expected = roundQty(perServing * Number(orderItem.quantity || 0));
    const excess = roundQty(netDepleted - expected);
    if (excess <= OVER_DEPLETE_GAP) continue;

    repairs.push({
      orderItemId: orderItem.id,
      itemName: orderItem.itemNameSnapshot,
      soldQty: Number(orderItem.quantity || 0),
      soldAt: group.firstSaleAt,
      ingredientId: ingredient.id,
      ingredientName: ingredient.name,
      unit: ingredient.unit,
      unitCost: num(ingredient.unitCost),
      locationId: group.locationId,
      locationName: locationById.get(group.locationId) || group.locationId,
      branchId: group.branchId,
      netDepleted,
      expected,
      excess,
      costNow: roundQty(netDepleted * num(ingredient.unitCost)),
      costAfter: roundQty(expected * num(ingredient.unitCost)),
    });
  }

  repairs.sort((a, b) => a.soldAt - b.soldAt);

  return {
    repairs,
    laterCounts,
    balances: balances.map((row) => ({
      ...row,
      ingredientName: ingredientById.get(row.ingredientId)?.name,
      locationName: locationById.get(row.locationId) || row.locationId,
      onHandQty: num(row.onHandQty),
    })),
  };
}

async function buildWaterPlan(tenantId) {
  const water = await prisma.inventoryIngredient.findFirst({
    where: { tenantId, name: WATER_NAME },
    select: { id: true, name: true, unit: true, unitCost: true, updatedAt: true },
  });
  if (!water) {
    return { needed: false, reason: "1Lwater ingredient was not found." };
  }
  if (water.unit !== WATER_PACK_UNIT) {
    return {
      needed: false,
      reason: `1Lwater unit is "${water.unit}", not ${WATER_PACK_UNIT}.`,
    };
  }

  const pairs = await prisma.inventoryUnitConversion.findMany({
    where: { tenantId, status: "ACTIVE" },
    select: { fromUnit: true, toUnit: true, factor: true },
  });
  const bottlesPerPack = convertQtyUsingPairs(
    1,
    WATER_PACK_UNIT,
    WATER_PIECE_UNIT,
    pairs,
  );
  if (roundQty(bottlesPerPack || 0) !== WATER_BOTTLES_PER_PACK) {
    throw new Error(
      "1L Water conversion is not 1 pack = 6 bottles. Fix that conversion before repairing water.",
    );
  }

  const [ledger, locations, balances] = await Promise.all([
    prisma.inventoryLedgerEntry.findMany({
      where: { tenantId, ingredientId: water.id },
      orderBy: { createdAt: "asc" },
    }),
    prisma.inventoryLocation.findMany({
      where: { tenantId },
      select: { id: true, name: true },
    }),
    prisma.inventoryStockBalance.findMany({
      where: { tenantId, ingredientId: water.id },
      select: { id: true, locationId: true, onHandQty: true },
    }),
  ]);

  const locationById = new Map(locations.map((row) => [row.id, row.name]));
  const firstPackSale = ledger.find(
    (row) =>
      row.entryType === "SALE_DEPLETE" &&
      Math.abs(num(row.quantityDelta)) > 0.1 &&
      Math.abs(num(row.quantityDelta)) < 0.2,
  );
  const unitChangeAt = firstPackSale
    ? firstPackSale.createdAt
    : water.updatedAt;

  const laterCounts = ledger.filter(
    (row) => row.entryType === "COUNT_ADJUST" && row.createdAt >= unitChangeAt,
  );

  const bottleRows = ledger.filter((row) => row.createdAt < unitChangeAt);
  const unconvertedBottleSale = ledger.some(
    (row) =>
      row.entryType === "SALE_DEPLETE" &&
      Math.abs(num(row.quantityDelta)) >= 0.9,
  );
  const unconvertedBottleStock = bottleRows.some(
    (row) =>
      row.entryType !== "SALE_DEPLETE" &&
      Math.abs(num(row.quantityDelta)) >= 12,
  );
  const stillBottles = unconvertedBottleSale || unconvertedBottleStock;
  if (!stillBottles) {
    return {
      needed: false,
      reason: "1L Water bottle rows are already converted to packs.",
      laterCounts: [],
      water,
    };
  }

  const convertedRows = bottleRows.map((row) => ({
    id: row.id,
    createdAt: row.createdAt,
    entryType: row.entryType,
    locationId: row.locationId,
    locationName: locationById.get(row.locationId) || row.locationId,
    oldDelta: num(row.quantityDelta),
    newDelta: roundQty(num(row.quantityDelta) / WATER_BOTTLES_PER_PACK),
  }));

  const nextByLocation = new Map();
  for (const row of ledger) {
    const oldDelta = num(row.quantityDelta);
    const nextDelta =
      row.createdAt < unitChangeAt
        ? roundQty(oldDelta / WATER_BOTTLES_PER_PACK)
        : oldDelta;
    const key = row.locationId;
    nextByLocation.set(key, roundQty((nextByLocation.get(key) || 0) + nextDelta));
  }

  const balanceChanges = balances.map((row) => ({
    id: row.id,
    locationId: row.locationId,
    locationName: locationById.get(row.locationId) || row.locationId,
    oldQty: num(row.onHandQty),
    newQty: nextByLocation.get(row.locationId) || 0,
  }));

  for (const [locationId, newQty] of nextByLocation.entries()) {
    if (balances.some((row) => row.locationId === locationId)) continue;
    balanceChanges.push({
      id: null,
      locationId,
      locationName: locationById.get(locationId) || locationId,
      oldQty: 0,
      newQty,
    });
  }

  return {
    needed: true,
    water,
    unitChangeAt,
    laterCounts,
    convertedRows,
    balanceChanges,
    unitCost: num(water.unitCost),
  };
}

function printDrinkPlan(plan) {
  if (plan.laterCounts.length) {
    console.log(
      "Beer/Arada stopped: those items were counted after the wrong case deductions.",
    );
    return;
  }
  if (plan.repairs.length === 0) {
    console.log("No whole-case Beer/Arada sales need repair.");
    return;
  }

  console.log("Beer / Arada sales to repair:");
  for (const row of plan.repairs) {
    console.log(
      [
        row.soldAt.toISOString(),
        row.itemName,
        `sold ${row.soldQty}`,
        row.locationName,
        `now -${row.netDepleted} ${row.unit}`,
        `keep -${row.expected} ${row.unit}`,
        `put back +${row.excess} ${row.unit}`,
        `cost ${row.costNow} -> ${row.costAfter} ETB`,
      ].join(" | "),
    );
  }

  const putBackByKey = new Map();
  for (const row of plan.repairs) {
    const key = `${row.ingredientId}:${row.locationId}`;
    putBackByKey.set(key, roundQty((putBackByKey.get(key) || 0) + row.excess));
  }

  console.log("Beer / Arada balances:");
  for (const row of plan.balances) {
    const add = putBackByKey.get(`${row.ingredientId}:${row.locationId}`) || 0;
    if (!add && !/bar 2|barista/i.test(row.locationName || "")) continue;
    console.log(
      `  ${row.ingredientName} @ ${row.locationName}: ${row.onHandQty} -> ${roundQty(row.onHandQty + add)}`,
    );
  }

  const costBack = plan.repairs.reduce(
    (sum, row) => sum + (row.costNow - row.costAfter),
    0,
  );
  console.log(`Beer / Arada cost to put back: ${roundQty(costBack)} ETB.`);
}

function printWaterPlan(plan) {
  console.log("");
  if (!plan.needed) {
    console.log(`1L Water: ${plan.reason}`);
    return;
  }
  if (plan.laterCounts.length) {
    console.log(
      "1L Water stopped: it was counted after the unit became pack. Repairing now could convert that count twice.",
    );
    return;
  }

  console.log(
    `1L Water bottle rows before ${plan.unitChangeAt.toISOString()} will be divided by 6:`,
  );
  for (const row of plan.convertedRows) {
    console.log(
      `  ${row.createdAt.toISOString()} ${row.locationName} ${row.entryType} ${row.oldDelta} -> ${row.newDelta}`,
    );
  }
  console.log("1L Water balances:");
  let oldValue = 0;
  let newValue = 0;
  for (const row of plan.balanceChanges) {
    oldValue += row.oldQty * plan.unitCost;
    newValue += row.newQty * plan.unitCost;
    console.log(
      `  ${row.locationName}: ${row.oldQty} -> ${row.newQty} pack`,
    );
  }
  console.log(
    `1L Water stock value: ${roundQty(oldValue)} -> ${roundQty(newValue)} ETB.`,
  );
}

async function applyDrinkRepairs(tx, tenantId, plan) {
  if (plan.laterCounts.length || plan.repairs.length === 0) return 0;
  for (const row of plan.repairs) {
    const existing = await tx.inventoryLedgerEntry.findFirst({
      where: {
        tenantId,
        orderItemId: row.orderItemId,
        ingredientId: row.ingredientId,
        note: { startsWith: REPAIR_NOTE_PREFIX },
      },
      select: { id: true },
    });
    if (existing) {
      throw new Error(`Repair already exists for order item ${row.orderItemId}.`);
    }

    await tx.inventoryStockBalance.update({
      where: {
        locationId_ingredientId: {
          locationId: row.locationId,
          ingredientId: row.ingredientId,
        },
      },
      data: { onHandQty: { increment: row.excess } },
    });

    await tx.inventoryLedgerEntry.create({
      data: {
        tenantId,
        branchId: row.branchId,
        locationId: row.locationId,
        ingredientId: row.ingredientId,
        entryType: "REVERSAL",
        quantityDelta: new Prisma.Decimal(row.excess),
        orderItemId: row.orderItemId,
        note: repairNote(row.itemName, row.soldQty, row.expected, row.unit),
      },
    });
  }
  return plan.repairs.length;
}

async function applyWaterRepair(tx, tenantId, plan) {
  if (!plan.needed || plan.laterCounts.length) return 0;

  for (const row of plan.convertedRows) {
    await tx.inventoryLedgerEntry.update({
      where: { id: row.id },
      data: { quantityDelta: new Prisma.Decimal(row.newDelta) },
    });
  }

  for (const row of plan.balanceChanges) {
    if (row.id) {
      await tx.inventoryStockBalance.update({
        where: { id: row.id },
        data: { onHandQty: new Prisma.Decimal(row.newQty) },
      });
    } else {
      await tx.inventoryStockBalance.create({
        data: {
          tenantId,
          locationId: row.locationId,
          ingredientId: plan.water.id,
          onHandQty: new Prisma.Decimal(row.newQty),
        },
      });
    }
  }
  return plan.convertedRows.length;
}

function writeUndoFile(waterPlan) {
  if (!waterPlan.needed || waterPlan.laterCounts.length) return;
  const payload = {
    savedAt: new Date().toISOString(),
    waterIngredientId: waterPlan.water.id,
    ledger: waterPlan.convertedRows.map((row) => ({
      id: row.id,
      oldDelta: row.oldDelta,
      newDelta: row.newDelta,
    })),
    balances: waterPlan.balanceChanges.map((row) => ({
      id: row.id,
      locationId: row.locationId,
      oldQty: row.oldQty,
      newQty: row.newQty,
    })),
  };
  fs.writeFileSync(UNDO_FILE, JSON.stringify(payload, null, 2));
}

async function loadRepairRows(tenantId) {
  return prisma.inventoryLedgerEntry.findMany({
    where: {
      tenantId,
      note: { startsWith: REPAIR_NOTE_PREFIX },
    },
    orderBy: { createdAt: "asc" },
  });
}

function readUndoFile() {
  if (!fs.existsSync(UNDO_FILE)) return null;
  return JSON.parse(fs.readFileSync(UNDO_FILE, "utf8"));
}

async function revertRepairs(tenantId, apply) {
  const rows = await loadRepairRows(tenantId);
  const undo = readUndoFile();

  if (rows.length === 0 && !undo) {
    console.log("No Canvas repair rows found. Nothing to revert.");
    return;
  }

  if (rows.length) {
    console.log(
      apply ? "Reverting Beer/Arada repair rows:" : "Beer/Arada repair rows that revert would remove:",
    );
    for (const row of rows) {
      console.log(
        `  ${row.createdAt.toISOString()} ${row.entryType} ${row.quantityDelta} order ${row.orderItemId} ${row.note}`,
      );
    }
  }

  if (undo) {
    console.log(
      apply
        ? "Restoring 1L Water bottle quantities:"
        : "1L Water rows that revert would restore:",
    );
    for (const row of undo.ledger) {
      console.log(`  ledger ${row.id}: ${row.newDelta} -> ${row.oldDelta}`);
    }
    for (const row of undo.balances) {
      console.log(`  balance ${row.locationId}: ${row.newQty} -> ${row.oldQty}`);
    }
  } else {
    console.log(
      "No 1L Water undo file found. Water revert needs scripts/canvas-inventory-repair-undo.json from the apply step.",
    );
  }

  if (!apply) {
    console.log("Dry run only. Re-run with --revert --apply to undo the repair.");
    return;
  }

  await prisma.$transaction(async (tx) => {
    for (const row of rows) {
      if (!row.locationId) {
        throw new Error(`Repair row ${row.id} has no location.`);
      }
      await tx.inventoryStockBalance.update({
        where: {
          locationId_ingredientId: {
            locationId: row.locationId,
            ingredientId: row.ingredientId,
          },
        },
        data: { onHandQty: { decrement: row.quantityDelta } },
      });
      await tx.inventoryLedgerEntry.delete({ where: { id: row.id } });
    }

    if (undo) {
      for (const row of undo.ledger) {
        await tx.inventoryLedgerEntry.update({
          where: { id: row.id },
          data: { quantityDelta: new Prisma.Decimal(row.oldDelta) },
        });
      }
      for (const row of undo.balances) {
        if (!row.id) continue;
        await tx.inventoryStockBalance.update({
          where: { id: row.id },
          data: { onHandQty: new Prisma.Decimal(row.oldQty) },
        });
      }
    }
  });

  if (undo) fs.unlinkSync(UNDO_FILE);
  console.log("Revert finished.");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const tenant = await loadCanvasTenant();

  if (args.revert) {
    await revertRepairs(tenant.id, args.apply);
    return;
  }

  const drinkPlan = await buildRepairPlan(tenant.id);
  const waterPlan = await buildWaterPlan(tenant.id);

  console.log(`Tenant: ${tenant.displayName} (${tenant.id})`);
  console.log(`Mode: ${args.apply ? "APPLY" : "DRY RUN"}`);
  console.log("");
  printDrinkPlan(drinkPlan);
  printWaterPlan(waterPlan);
  console.log("");
  console.log("Bills and payments stay unchanged.");

  if (drinkPlan.laterCounts.length || (waterPlan.needed && waterPlan.laterCounts.length)) {
    process.exitCode = 1;
    return;
  }

  if (!args.apply) {
    console.log("Dry run only. Re-run with --apply to write the repair.");
    return;
  }

  writeUndoFile(waterPlan);
  const applied = await prisma.$transaction(async (tx) => {
    const drinks = await applyDrinkRepairs(tx, tenant.id, drinkPlan);
    const water = await applyWaterRepair(tx, tenant.id, waterPlan);
    return { drinks, water };
  });
  console.log(
    `Applied ${applied.drinks} Beer/Arada repair rows and converted ${applied.water} 1L Water ledger rows.`,
  );
}

main()
  .catch((error) => {
    console.error(error.message || error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
