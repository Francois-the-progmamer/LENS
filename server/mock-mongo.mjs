import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { ObjectId } from 'mongodb';

function serializeTyped(value) {
  if (value instanceof Date) return { __lensType: 'Date', value: value.toISOString() };
  if (value instanceof ObjectId) return { __lensType: 'ObjectId', value: value.toHexString() };
  if (Array.isArray(value)) return value.map(serializeTyped);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = serializeTyped(v);
    }
    return out;
  }
  return value;
}

function deserializeTyped(value) {
  if (Array.isArray(value)) return value.map(deserializeTyped);
  if (value && typeof value === 'object') {
    if (value.__lensType === 'Date' && typeof value.value === 'string') {
      return new Date(value.value);
    }
    if (value.__lensType === 'ObjectId' && typeof value.value === 'string') {
      try {
        return new ObjectId(value.value);
      } catch {
        return value.value;
      }
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = deserializeTyped(v);
    }
    return out;
  }
  return value;
}

function cloneValue(value) {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof ObjectId) return new ObjectId(value.toHexString());
  if (Array.isArray(value)) return value.map(cloneValue);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = cloneValue(v);
    }
    return out;
  }
  return value;
}

function normalizeComparable(val) {
  if (val instanceof ObjectId) return val.toHexString();
  if (val instanceof Date) return val.getTime();
  return val;
}

function valuesEqual(a, b) {
  return normalizeComparable(a) === normalizeComparable(b);
}

function getByPath(obj, path) {
  if (!obj || typeof obj !== 'object') return undefined;
  if (Object.hasOwn(obj, path)) return obj[path];
  const parts = path.split('.');
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function setByPath(obj, path, value) {
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (!cur[key] || typeof cur[key] !== 'object') cur[key] = {};
    cur = cur[key];
  }
  cur[parts[parts.length - 1]] = cloneValue(value);
}

function matchesCondition(docValue, cond) {
  if (cond !== null && typeof cond === 'object' && !(cond instanceof Date) && !(cond instanceof ObjectId) && !(cond instanceof RegExp)) {
    const keys = Object.keys(cond);
    const isOperatorObj = keys.some((k) => k.startsWith('$'));
    if (isOperatorObj) {
      if ('$eq' in cond && !valuesEqual(docValue, cond.$eq)) return false;
      if ('$ne' in cond) {
        if (Array.isArray(docValue)) {
          if (docValue.some((item) => valuesEqual(item, cond.$ne))) return false;
        } else if (valuesEqual(docValue, cond.$ne)) {
          return false;
        }
      }
      if ('$in' in cond) {
        const list = Array.isArray(cond.$in) ? cond.$in : [];
        if (Array.isArray(docValue)) {
          if (!docValue.some((item) => list.some((target) => valuesEqual(item, target)))) return false;
        } else if (!list.some((target) => valuesEqual(docValue, target))) {
          return false;
        }
      }
      if ('$nin' in cond) {
        const list = Array.isArray(cond.$nin) ? cond.$nin : [];
        if (list.some((target) => valuesEqual(docValue, target))) return false;
      }
      if ('$gte' in cond && !(normalizeComparable(docValue) >= normalizeComparable(cond.$gte))) return false;
      if ('$gt' in cond && !(normalizeComparable(docValue) > normalizeComparable(cond.$gt))) return false;
      if ('$lte' in cond && !(normalizeComparable(docValue) <= normalizeComparable(cond.$lte))) return false;
      if ('$lt' in cond && !(normalizeComparable(docValue) < normalizeComparable(cond.$lt))) return false;
      if ('$exists' in cond) {
        const exists = docValue !== undefined;
        if (Boolean(cond.$exists) !== exists) return false;
      }
      if ('$regex' in cond) {
        const flags = cond.$options || '';
        const re = cond.$regex instanceof RegExp ? cond.$regex : new RegExp(cond.$regex, flags);
        if (Array.isArray(docValue)) {
          if (!docValue.some((item) => typeof item === 'string' && re.test(item))) return false;
        } else if (typeof docValue !== 'string' || !re.test(docValue)) {
          return false;
        }
      }
      if ('$elemMatch' in cond) {
        if (!Array.isArray(docValue)) return false;
        return docValue.some((item) => matchesCondition(item, cond.$elemMatch));
      }
      return true;
    }
  }
  if (cond instanceof RegExp) {
    if (Array.isArray(docValue)) return docValue.some((item) => typeof item === 'string' && cond.test(item));
    return typeof docValue === 'string' && cond.test(docValue);
  }
  if (Array.isArray(docValue) && !Array.isArray(cond)) {
    return docValue.some((item) => valuesEqual(item, cond));
  }
  return valuesEqual(docValue, cond);
}

function matchesFilter(doc, filter) {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [key, value] of Object.entries(filter)) {
    if (key === '$or') {
      if (!Array.isArray(value) || !value.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (key === '$and') {
      if (!Array.isArray(value) || !value.every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const docValue = getByPath(doc, key);
    if (!matchesCondition(docValue, value)) return false;
  }
  return true;
}

function applyProjection(doc, projection) {
  if (!projection || Object.keys(projection).length === 0) return cloneValue(doc);
  const out = {};
  const includeKeys = Object.entries(projection).filter(([, v]) => v).map(([k]) => k);
  if (includeKeys.length > 0) {
    if (projection._id !== 0 && '_id' in doc) out._id = cloneValue(doc._id);
    for (const key of includeKeys) {
      if (key in doc) out[key] = cloneValue(doc[key]);
    }
    return out;
  }
  for (const [k, v] of Object.entries(doc)) {
    if (projection[k] !== 0) out[k] = cloneValue(v);
  }
  return out;
}

function compareDocs(a, b, sortSpec) {
  for (const [field, dir] of Object.entries(sortSpec)) {
    const va = normalizeComparable(getByPath(a, field));
    const vb = normalizeComparable(getByPath(b, field));
    if (va === vb) continue;
    if (va === undefined || va === null) return dir >= 0 ? -1 : 1;
    if (vb === undefined || vb === null) return dir >= 0 ? 1 : -1;
    if (va < vb) return dir >= 0 ? -1 : 1;
    if (va > vb) return dir >= 0 ? 1 : -1;
  }
  return 0;
}

class MockCursor {
  constructor(docs, projection) {
    this._docs = docs;
    this._projection = projection;
    this._sort = null;
    this._skip = 0;
    this._limit = null;
  }

  sort(spec) {
    this._sort = spec;
    return this;
  }

  skip(n) {
    this._skip = Math.max(0, Number(n) || 0);
    return this;
  }

  limit(n) {
    this._limit = Number(n);
    return this;
  }

  async toArray() {
    let result = [...this._docs];
    if (this._sort) {
      result.sort((a, b) => compareDocs(a, b, this._sort));
    }
    if (this._skip > 0) {
      result = result.slice(this._skip);
    }
    if (this._limit !== null && this._limit > 0) {
      result = result.slice(0, this._limit);
    }
    return result.map((doc) => applyProjection(doc, this._projection));
  }
}

class MockCollection {
  constructor(name, onMutate) {
    this.name = name;
    this.docs = [];
    this._onMutate = onMutate;
  }

  async createIndex() {
    return 'mock_index';
  }

  async countDocuments(filter = {}) {
    return this.docs.filter((doc) => matchesFilter(doc, filter)).length;
  }

  async findOne(filter = {}, options = {}) {
    let matched = this.docs.filter((doc) => matchesFilter(doc, filter));
    if (options.sort && matched.length > 1) {
      matched = [...matched].sort((a, b) => compareDocs(a, b, options.sort));
    }
    const found = matched[0];
    return found ? applyProjection(found, options.projection) : null;
  }

  find(filter = {}, options = {}) {
    const matched = this.docs.filter((doc) => matchesFilter(doc, filter));
    return new MockCursor(matched, options.projection);
  }

  async insertOne(doc, options = {}) {
    const copy = cloneValue(doc);
    if (copy._id === undefined) copy._id = new ObjectId();

    if (typeof options.session?._stageInsert === 'function') {
      options.session._stageInsert(this, copy);
    } else {
      this.docs.push(copy);
      this._onMutate?.();
    }

    return { acknowledged: true, insertedId: copy._id };
  }

  async insertMany(docs, options = {}) {
    const insertedIds = {};
    for (let i = 0; i < docs.length; i++) {
      const res = await this.insertOne(docs[i], options);
      insertedIds[i] = res.insertedId;
    }
    return { acknowledged: true, insertedCount: docs.length, insertedIds };
  }

  _applyUpdate(doc, update, isInsert) {
    if (update.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        setByPath(doc, k, v);
      }
    }
    if (isInsert && update.$setOnInsert) {
      for (const [k, v] of Object.entries(update.$setOnInsert)) {
        setByPath(doc, k, v);
      }
    }
    if (update.$inc) {
      for (const [k, v] of Object.entries(update.$inc)) {
        const cur = Number(getByPath(doc, k) || 0);
        setByPath(doc, k, cur + Number(v));
      }
    }
  }

  async updateOne(filter, update, options = {}) {
    if (options.session?._stageUpdate) {
      return options.session._stageUpdate(this, filter, update);
    }

    const index = this.docs.findIndex((doc) => matchesFilter(doc, filter));
    if (index === -1) {
      if (options.upsert) {
        const base = {};
        for (const [k, v] of Object.entries(filter || {})) {
          if (!k.startsWith('$') && (typeof v !== 'object' || v === null || v instanceof ObjectId || v instanceof Date)) {
            base[k] = cloneValue(v);
          }
        }
        if (base._id === undefined) base._id = new ObjectId();
        this._applyUpdate(base, update, true);
        this.docs.push(base);
        this._onMutate?.();
        return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: base._id };
      }
      return { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
    }
    this._applyUpdate(this.docs[index], update, false);
    this._onMutate?.();
    return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
  }

  async updateMany(filter, update) {
    let matchedCount = 0;
    for (let i = 0; i < this.docs.length; i++) {
      if (matchesFilter(this.docs[i], filter)) {
        matchedCount += 1;
        this._applyUpdate(this.docs[i], update, false);
      }
    }
    if (matchedCount > 0) this._onMutate?.();
    return { acknowledged: true, matchedCount, modifiedCount: matchedCount };
  }

  async deleteOne(filter) {
    const index = this.docs.findIndex((doc) => matchesFilter(doc, filter));
    if (index === -1) return { acknowledged: true, deletedCount: 0 };
    this.docs.splice(index, 1);
    this._onMutate?.();
    return { acknowledged: true, deletedCount: 1 };
  }

  async deleteMany(filter = {}) {
    const before = this.docs.length;
    this.docs = this.docs.filter((doc) => !matchesFilter(doc, filter));
    const deletedCount = before - this.docs.length;
    if (deletedCount > 0) this._onMutate?.();
    return { acknowledged: true, deletedCount };
  }

  async distinct(field, filter = {}) {
    const seen = new Set();
    const out = [];
    for (const doc of this.docs) {
      if (!matchesFilter(doc, filter)) continue;
      const val = getByPath(doc, field);
      if (val === undefined) continue;
      const key = String(normalizeComparable(val));
      if (!seen.has(key)) {
        seen.add(key);
        out.push(cloneValue(val));
      }
    }
    return out;
  }

  aggregate(pipeline = []) {
    const run = async () => {
      let rows = this.docs.map(cloneValue);
      for (const stage of pipeline) {
        if (stage.$match) {
          rows = rows.filter((doc) => matchesFilter(doc, stage.$match));
        } else if (stage.$group) {
          const spec = stage.$group;
          const groups = new Map();
          for (const doc of rows) {
            const keyVal = spec._id === null ? null : (typeof spec._id === 'string' && spec._id.startsWith('$') ? getByPath(doc, spec._id.slice(1)) : spec._id);
            const mapKey = String(keyVal);
            if (!groups.has(mapKey)) groups.set(mapKey, { _id: keyVal, items: [] });
            groups.get(mapKey).items.push(doc);
          }
          const out = [];
          for (const { _id, items } of groups.values()) {
            const entry = { _id };
            for (const [outField, expr] of Object.entries(spec)) {
              if (outField === '_id') continue;
              if (expr.$sum !== undefined) {
                if (typeof expr.$sum === 'number') {
                  entry[outField] = items.length * expr.$sum;
                } else if (typeof expr.$sum === 'string' && expr.$sum.startsWith('$')) {
                  const f = expr.$sum.slice(1);
                  entry[outField] = items.reduce((acc, d) => acc + (Number(getByPath(d, f)) || 0), 0);
                }
              } else if (expr.$avg !== undefined && typeof expr.$avg === 'string' && expr.$avg.startsWith('$')) {
                const f = expr.$avg.slice(1);
                const nums = items.map((d) => Number(getByPath(d, f))).filter((n) => Number.isFinite(n));
                entry[outField] = nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
              } else if (expr.$max !== undefined && typeof expr.$max === 'string' && expr.$max.startsWith('$')) {
                const f = expr.$max.slice(1);
                const vals = items.map((d) => getByPath(d, f)).filter((v) => v !== undefined && v !== null);
                entry[outField] = vals.reduce((best, v) => (best === null || normalizeComparable(v) > normalizeComparable(best) ? v : best), null);
              }
            }
            out.push(entry);
          }
          rows = out;
        }
      }
      return rows;
    };
    return { toArray: run };
  }
}

export function createMockDb({ persistPath = '' } = {}) {
  const map = new Map();
  let saveTimer = null;

  const saveNow = () => {
    if (!persistPath) return;
    try {
      const snapshot = {};
      for (const [name, col] of map.entries()) {
        snapshot[name] = serializeTyped(col.docs);
      }
      const tempPath = `${persistPath}.tmp`;
      writeFileSync(tempPath, JSON.stringify(snapshot), 'utf8');
      renameSync(tempPath, persistPath);
    } catch {
      // Ignore non-fatal snapshot persistence errors in read-only environments
    }
  };

  const scheduleSave = () => {
    if (!persistPath) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 120);
    saveTimer.unref?.();
  };

  if (persistPath && existsSync(persistPath)) {
    try {
      const raw = JSON.parse(readFileSync(persistPath, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [name, docs] of Object.entries(raw)) {
          const col = new MockCollection(name, scheduleSave);
          col.docs = Array.isArray(docs) ? deserializeTyped(docs) : [];
          map.set(name, col);
        }
      }
    } catch {
      // Start fresh if snapshot cannot be parsed
    }
  }

  return {
    collection(name) {
      if (!map.has(name)) map.set(name, new MockCollection(name, scheduleSave));
      return map.get(name);
    },

    startSession() {
      let ended = false;
      let active = false;
      let staged = new Map();
      let stagedUpdates = [];

      return {
        _stageInsert(collection, document) {
          if (!active || ended) {
            throw new Error('Mock transaction session is not active.');
          }
          if (!staged.has(collection)) staged.set(collection, []);
          staged.get(collection).push(document);
        },
                _stageUpdate(collection, filter, update) {
          if (!active || ended) {
            throw new Error('Mock transaction session is not active.');
          }

          const index = collection.docs.findIndex((doc) => matchesFilter(doc, filter));

          if (index === -1) {
            return {
              acknowledged: true,
              matchedCount: 0,
              modifiedCount: 0,
              upsertedCount: 0,
            };
          }

          const previous = [...stagedUpdates].reverse().find(
            (item) => item.collection === collection && item.index === index
          );

          const next = cloneValue(previous?.document ?? collection.docs[index]);
          collection._applyUpdate(next, update, false);
          stagedUpdates.push({ collection, index, document: next });

          return {
            acknowledged: true,
            matchedCount: 1,
            modifiedCount: 1,
            upsertedCount: 0,
          };
        },

        async withTransaction(callback) {
          if (ended || active) {
            throw new Error('Mock transaction session cannot start another transaction.');
          }

          active = true;
          staged = new Map();

          try {
            const result = await callback();

            // Commit staged updates and inserts synchronously.
            for (const item of stagedUpdates) {
              item.collection.docs[item.index] = item.document;
            }

            for (const [collection, documents] of staged.entries()) {
              collection.docs.push(...documents);
            }

            if (staged.size > 0 || stagedUpdates.length > 0) scheduleSave();
            return result;
          } catch (error) {
            staged.clear();
            stagedUpdates = [];
            throw error;
          } finally {
            active = false;
            staged.clear();
            stagedUpdates = [];
          }
        },

        async endSession() {
          active = false;
          staged.clear();
          stagedUpdates = [];
          ended = true;
        },
      };
    },
  };
}
