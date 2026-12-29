import Order from '../models/Order.model.js';
import MenuItem from '../models/MenuItem.model.js';
import InventoryItem from '../../inventory/models/InventoryItem.model.js';
import StockTransaction from '../../inventory/models/StockTransaction.model.js';

// Recipes are often in g/ml while stock is kept in kg/liter
const UNIT_FACTORS = {
  g: ['mass', 1], gram: ['mass', 1], grams: ['mass', 1], gm: ['mass', 1],
  kg: ['mass', 1000],
  ml: ['volume', 1],
  l: ['volume', 1000], liter: ['volume', 1000], litre: ['volume', 1000],
};

/** Returns null when the units cannot be converted */
const convertQuantity = (quantity, from, to) => {
  const a = String(from || to).trim().toLowerCase();
  const b = String(to).trim().toLowerCase();
  if (a === b) return quantity;
  const [kindA, factorA] = UNIT_FACTORS[a] || [];
  const [kindB, factorB] = UNIT_FACTORS[b] || [];
  if (!kindA || kindA !== kindB) return null;
  return (quantity * factorA) / factorB;
};

/**
 * Deduct the ingredients of a paid order from inventory, once per order.
 *
 * Never throws and never blocks the sale: the food is already sold, so a shortage takes
 * the stock down to 0 and is returned as a warning.
 * @returns {Promise<string[]>} warnings
 */
export const deductStockForOrder = async (order, user) => {
  const warnings = [];

  try {
    // Atomic claim, so payment and checkout cannot both deduct
    const claimed = await Order.findOneAndUpdate(
      { _id: order._id, stockDeducted: { $ne: true } },
      { $set: { stockDeducted: true } }
    );
    if (!claimed) return warnings;
    order.stockDeducted = true;

    // Total needed per inventory item (many menu items can share one)
    const required = new Map();
    for (const orderItem of order.items) {
      const menuItem = await MenuItem.findById(orderItem.menuItem).populate('ingredients.inventoryItem');

      for (const ingredient of menuItem?.ingredients || []) {
        const inventoryItem = ingredient.inventoryItem;
        if (!inventoryItem) continue;

        const perItem = convertQuantity(ingredient.quantity, ingredient.unit, inventoryItem.unit);
        if (perItem === null) {
          warnings.push(
            `${inventoryItem.name}: cannot convert ${ingredient.unit} to ${inventoryItem.unit}, stock not deducted`
          );
          continue;
        }

        const key = inventoryItem._id.toString();
        const entry = required.get(key) || { inventoryItem, quantity: 0 };
        entry.quantity += perItem * orderItem.quantity;
        required.set(key, entry);
      }
    }

    for (const { inventoryItem, quantity } of required.values()) {
      if (quantity <= 0) continue;
      const lastUsed = new Date();

      // Both calls return the document as it was BEFORE the update
      let before = await InventoryItem.findOneAndUpdate(
        { _id: inventoryItem._id, 'quantity.current': { $gte: quantity } },
        { $inc: { 'quantity.current': -quantity }, $set: { lastUsed } }
      );
      let deducted = quantity;

      if (!before) {
        before = await InventoryItem.findOneAndUpdate(
          { _id: inventoryItem._id },
          { $set: { 'quantity.current': 0, lastUsed } }
        );
        if (!before) continue;
        deducted = before.quantity.current;
        warnings.push(
          `${inventoryItem.name}: needed ${quantity} ${inventoryItem.unit}, only ${deducted} in stock`
        );
      }
      if (deducted <= 0) continue;

      await StockTransaction.create({
        hotel: order.hotel,
        inventoryItem: inventoryItem._id,
        transactionType: 'usage',
        quantity: deducted,
        unit: inventoryItem.unit,
        previousStock: before.quantity.current,
        newStock: before.quantity.current - deducted,
        reference: { type: 'order', id: order._id, number: order.orderNumber },
        reason: `POS Order ${order.orderNumber}`,
        performedBy: user._id,
      });
    }
  } catch (error) {
    console.error(`Stock deduction failed for order ${order.orderNumber}:`, error.message);
    warnings.push('Stock could not be fully updated. Please check inventory.');
  }

  return warnings;
};
