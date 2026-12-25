import { describe, expect, it } from 'vitest';
import {
  ALLERGENS,
  CITIES,
  DIETS,
  DietSchema,
  EVAL_TOKEN_PATH,
  HIGH_VALUE_APPROVAL_THRESHOLD_INR,
  MCP_PATH,
  MCP_TOOL_NAMES,
} from './index.js';

describe('competition contract constants', () => {
  it('exposes exactly the eight mandatory MCP tool names', () => {
    expect([...MCP_TOOL_NAMES]).toEqual([
      'search_restaurants',
      'get_menu',
      'add_to_cart',
      'view_cart',
      'preview_order',
      'place_order',
      'track_order',
      'cancel_order',
    ]);
  });

  it('accepts exactly the four specified diets', () => {
    expect([...DIETS].sort()).toEqual(['eggetarian', 'jain', 'nonveg', 'veg']);
    expect(DietSchema.safeParse('vegan').success).toBe(false);
    expect(DietSchema.safeParse('VEG').success).toBe(false);
  });

  it('matches the dataset allergen vocabulary and cities', () => {
    expect(ALLERGENS).toHaveLength(7);
    expect(CITIES).toHaveLength(6);
  });

  it('fixes the mandatory paths and approval threshold', () => {
    expect(EVAL_TOKEN_PATH).toBe('/api/eval/token');
    expect(MCP_PATH).toBe('/mcp');
    expect(HIGH_VALUE_APPROVAL_THRESHOLD_INR).toBe(2000);
  });
});
