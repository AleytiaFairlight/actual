/**
 * JSON → AQL query state. The Actual server API accepts a serialized query
 * state (the shape produced by the `q()` query builder), so we build that
 * state directly instead of depending on the builder implementation. This
 * keeps the module free of runtime dependencies and easy to test; the
 * serialized state is identical to what `q(...).serialize()` would produce.
 *
 * Examples:
 * ```json
 * { "table": "transactions", "filter": { "account": "<id>" }, "select": "*", "limit": 20 }
 * { "table": "accounts", "orderBy": { "name": "desc" } }
 * { "table": "transactions", "calculate": { "$sum": "$amount" } }
 * { "table": "transactions", "filter": { "$and": [{ "date": { "$gte": "2026-01-01" } }, { "cleared": true }] } }
 * ```
 */

export type QueryJson = {
  /** Table to query. See Actual's AQL documentation for the schema. */
  table: string;
  /** Fields to select: `"*"`, a field name, or a list of either. */
  select?: '*' | string | Array<string | Record<string, unknown>>;
  /**
   * Filter as AQL object expressions. An object is a single ANDed
   * expression (`{ field: value }`, operators like `{ $lt: v }` supported);
   * an array of objects chains multiple expressions together.
   */
  filter?: Record<string, unknown> | Array<Record<string, unknown>>;
  /**
   * Ordering: a field name (ascending), `{ field: 'desc' }` for
   * descending, or a list of either.
   */
  orderBy?:
    | string
    | Record<string, unknown>
    | Array<string | Record<string, unknown>>;
  /** Grouping: a field name, an expression object, or a list. */
  groupBy?:
    | string
    | Record<string, unknown>
    | Array<string | Record<string, unknown>>;
  /** Row limit. */
  limit?: number;
  /** Row offset. */
  offset?: number;
  /**
   * Aggregate calculation: an AQL expression like `{ "$sum": "$amount" }`.
   * Replaces the select list.
   */
  calculate?: string | Record<string, unknown>;
  /** Include tombstoned rows. */
  withDead?: boolean;
  /** Raw rows without reference expansion. */
  raw?: boolean;
  /** Table-specific options passed to the AQL compiler. */
  options?: Record<string, unknown>;
};

/**
 * Serialized AQL query state, matching the server's `QueryState` shape.
 * Everything is plain JSON, safe to send over the wire.
 */
export type SerializedQueryState = {
  table: string;
  tableOptions: Record<string, unknown>;
  filterExpressions: Array<Record<string, unknown>>;
  selectExpressions: Array<Record<string, unknown> | string | '*'>;
  groupExpressions: Array<Record<string, unknown> | string>;
  orderExpressions: Array<Record<string, unknown> | string>;
  calculation: boolean;
  rawMode: boolean;
  withDead: boolean;
  validateRefs: boolean;
  limit: number | null;
  offset: number | null;
};

export type QueryStateBuilder = {
  filter(expr: Record<string, unknown>): QueryStateBuilder;
  select(exprs: '*' | string | Record<string, unknown> | Array<string | Record<string, unknown>>): QueryStateBuilder;
  orderBy(exprs: string | Record<string, unknown> | Array<string | Record<string, unknown>>): QueryStateBuilder;
  groupBy(exprs: string | Record<string, unknown> | Array<string | Record<string, unknown>>): QueryStateBuilder;
  limit(num: number): QueryStateBuilder;
  offset(num: number): QueryStateBuilder;
  calculate(expr: string | Record<string, unknown>): QueryStateBuilder;
  withDead(): QueryStateBuilder;
  raw(): QueryStateBuilder;
  options(opts: Record<string, unknown>): QueryStateBuilder;
  serialize(): SerializedQueryState;
};

function createQueryStateBuilder(table: string): QueryStateBuilder {
  const state: SerializedQueryState = {
    table,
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
  };

  const builder: QueryStateBuilder = {
    filter(expr) {
      state.filterExpressions.push(expr);
      return builder;
    },
    select(exprs) {
      state.selectExpressions = Array.isArray(exprs) ? exprs : [exprs];
      state.calculation = false;
      return builder;
    },
    orderBy(exprs) {
      state.orderExpressions = Array.isArray(exprs) ? exprs : [exprs];
      return builder;
    },
    groupBy(exprs) {
      state.groupExpressions = Array.isArray(exprs) ? exprs : [exprs];
      return builder;
    },
    limit(num) {
      state.limit = num;
      return builder;
    },
    offset(num) {
      state.offset = num;
      return builder;
    },
    calculate(expr) {
      state.selectExpressions = [{ result: expr }];
      state.calculation = true;
      return builder;
    },
    withDead() {
      state.withDead = true;
      return builder;
    },
    raw() {
      state.rawMode = true;
      return builder;
    },
    options(opts) {
      state.tableOptions = opts;
      return builder;
    },
    serialize() {
      return state;
    },
  };

  return builder;
}

function toArray<T>(value: T | T[]): T[] {
  return Array.isArray(value) ? value : [value];
}

/**
 * Rebuilds a serializable AQL query state from JSON. The returned builder
 * exposes `.serialize()`, which is exactly what `aqlQuery` sends to the
 * server, so it can be passed straight through.
 */
export function buildQuery(json: QueryJson): QueryStateBuilder {
  const builder = createQueryStateBuilder(json.table);

  if (json.select !== undefined) {
    builder.select(json.select);
  }
  if (json.filter !== undefined) {
    for (const expression of toArray(json.filter)) {
      builder.filter(expression);
    }
  }
  if (json.orderBy !== undefined) {
    builder.orderBy(toArray(json.orderBy));
  }
  if (json.groupBy !== undefined) {
    builder.groupBy(toArray(json.groupBy));
  }
  if (json.limit !== undefined) {
    builder.limit(json.limit);
  }
  if (json.offset !== undefined) {
    builder.offset(json.offset);
  }
  if (json.calculate !== undefined) {
    builder.calculate(json.calculate);
  }
  if (json.withDead) {
    builder.withDead();
  }
  if (json.raw) {
    builder.raw();
  }
  if (json.options !== undefined) {
    builder.options(json.options);
  }

  return builder;
}
