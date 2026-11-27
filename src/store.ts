import { Database } from 'bun:sqlite';

export interface Mapping {
  group: string;
  artifact: string;
  root: string;
  classifiers: string[];
  extensions: string[];
  enabled: boolean;
  generation: number;
}
export type MappingInput = Omit<Mapping, 'generation'>;

interface Row {
  gid: string; aid: string; root: string; classifiers: string;
  extensions: string; enabled: number; generation: number;
}
function decode(row: Row): Mapping {
  return { group: row.gid, artifact: row.aid, root: row.root,
    classifiers: JSON.parse(row.classifiers), extensions: JSON.parse(row.extensions),
    enabled: Boolean(row.enabled), generation: row.generation };
}

export class Store {
  private db: Database;
  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS mappings (
        generation INTEGER PRIMARY KEY AUTOINCREMENT,
        gid TEXT NOT NULL, aid TEXT NOT NULL, root TEXT NOT NULL,
        classifiers TEXT NOT NULL, extensions TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), UNIQUE(gid,aid)
      );
      CREATE TABLE IF NOT EXISTS selections (
        generation INTEGER NOT NULL REFERENCES mappings(generation) ON DELETE CASCADE,
        path TEXT NOT NULL, url TEXT NOT NULL, PRIMARY KEY(generation,path)
      );`);
  }
  close() { this.db.close(); }
  get(group: string, artifact: string): Mapping | null {
    const row = this.db.query<Row, [string,string]>('SELECT * FROM mappings WHERE gid=? AND aid=?').get(group, artifact);
    return row ? decode(row) : null;
  }
  list(): Mapping[] {
    return this.db.query<Row, []>('SELECT * FROM mappings ORDER BY gid,aid').all().map(decode);
  }
  create(m: MappingInput): Mapping | null {
    const row = this.db.query<Row, [string,string,string,string,string,number]>(`INSERT INTO mappings
      (gid,aid,root,classifiers,extensions,enabled) VALUES(?,?,?,?,?,?)
      ON CONFLICT(gid,aid) DO NOTHING RETURNING *`).get(m.group, m.artifact, m.root,
      JSON.stringify(m.classifiers), JSON.stringify(m.extensions), Number(m.enabled));
    return row ? decode(row) : null;
  }
  replace(m: MappingInput, generation: number): Mapping | null {
    // CAS, foreign-key cascade and allocation of a fresh generation are atomic.
    return this.db.transaction(() => {
      const { changes } = this.db.query('DELETE FROM mappings WHERE gid=? AND aid=? AND generation=?')
        .run(m.group, m.artifact, generation);
      return changes ? this.create(m) : null;
    }).immediate();
  }
  remove(group: string, artifact: string): boolean {
    return this.db.query('DELETE FROM mappings WHERE gid=? AND aid=?').run(group, artifact).changes > 0;
  }
  remember(m: Mapping, path: string, url: string): boolean {
    return this.db.query(`INSERT INTO selections(generation,path,url)
      SELECT generation,?,? FROM mappings WHERE gid=? AND aid=? AND generation=? AND enabled=1
      ON CONFLICT(generation,path) DO UPDATE SET url=excluded.url`)
      .run(path,url,m.group,m.artifact,m.generation).changes > 0;
  }
  lookup(m: Mapping, path: string): string | null {
    return this.db.query<{url:string}, [string,string,number,string]>(`SELECT url FROM selections JOIN mappings USING(generation)
      WHERE gid=? AND aid=? AND generation=? AND enabled=1 AND path=?`).get(m.group,m.artifact,m.generation,path)?.url ?? null;
  }
}