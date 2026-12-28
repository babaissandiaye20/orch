import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.ORCH_HOME = mkdtempSync(join(tmpdir(), 'orch-home-'));
delete process.env.TYPESAFE_API_KEY;
