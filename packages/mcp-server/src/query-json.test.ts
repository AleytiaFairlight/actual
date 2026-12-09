import { describe, expect, it } from 'vitest';

import { buildQuery } from './query-json';

describe('buildQuery', () => {
  it('builds a minimal query with defaults', () => {
    expect(buildQuery({ table: 'accounts' }).serialize()).toEqual({
      table: 'accounts',
      tableOptions: {},
      filterExpressions: [],
      selectExpressions: [],
      groupExpressions: [],
      orderExpressions: [],
      calculation: false,
      rawMode: false,
      withDead: false,
      validateRefs: true,
      limit: null,
      offset: null,
    });
  });

  it('serializes filters, selects, ordering and limits', () => {
    const state = buildQuery({
      table: 'transactions',
      filter: { account: 'acct-1', date: { $gte: '2026-01-01' } },
      select: '*',
      orderBy: { date: 'desc' },
      limit: 50,
      offset: 10,
    }).serialize();

    expect(state.filterExpressions).toEqual([
      { account: 'acct-1', date: { $gte: '2026-01-01' } },
    ]);
    expect(state.selectExpressions).toEqual(['*']);
    expect(state.orderExpressions).toEqual([{ date: 'desc' }]);
    expect(state.limit).toBe(50);
    expect(state.offset).toBe(10);
  });

  it('chains multiple filter expressions (AND semantics)', () => {
    const state = buildQuery({
      table: 'transactions',
      filter: [{ cleared: true }, { amount: 12550 }],
    }).serialize();

    expect(state.filterExpressions).toEqual([
      { cleared: true },
      { amount: 12550 },
    ]);
  });

  it('accepts an AQL $and expression as a single filter', () => {
    const state = buildQuery({
      table: 'transactions',
      filter: {
        $and: [{ date: { $gte: '2026-01-01' } }, { date: { $lte: '2026-01-31' } }],
      },
    }).serialize();

    expect(state.filterExpressions).toEqual([
      {
        $and: [
          { date: { $gte: '2026-01-01' } },
          { date: { $lte: '2026-01-31' } },
        ],
      },
    ]);
  });

  it('supports aggregate calculations', () => {
    const state = buildQuery({
      table: 'transactions',
      calculate: { $sum: '$amount' },
    }).serialize();

    expect(state.calculation).toBe(true);
    expect(state.selectExpressions).toEqual([{ result: { $sum: '$amount' } }]);
  });

  it('supports grouping', () => {
    const state = buildQuery({
      table: 'transactions',
      select: [{ id: '$id' }],
      groupBy: ['account', 'category'],
    }).serialize();

    expect(state.groupExpressions).toEqual(['account', 'category']);
    expect(state.selectExpressions).toEqual([{ id: '$id' }]);
  });

  it('toggles withDead, raw and table options', () => {
    const state = buildQuery({
      table: 'transactions',
      withDead: true,
      raw: true,
      options: { splits: 'grouped' },
    }).serialize();

    expect(state.withDead).toBe(true);
    expect(state.rawMode).toBe(true);
    expect(state.tableOptions).toEqual({ splits: 'grouped' });
  });
});
