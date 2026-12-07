/**
 * The Bench's browser-safe half (#236): the catalog, the patch's shape and the
 * command union, for the window. No runtime and no files: `Bench` and
 * `BenchPatchFiles` are Node's (`bench/index.ts`).
 */
export {
  BENCH_PATCH_NAME,
  type BenchCommand,
  type BenchCommandInput,
  type BenchResult,
  benchCommandSchema,
} from './commands.js'
export {
  BENCH_MODULES,
  type BenchModuleSpec,
  type BenchParamSpec,
  clampParam,
  defaultParams,
  isModuleType,
  MODULATOR_TYPES,
  type ModulatorType,
  type ModuleType,
  moduleSpec,
  PROCESSOR_TYPES,
  type ProcessorType,
  paramSpec,
} from './modules.js'
export {
  type BenchConnection,
  type BenchModulator,
  type BenchPatch,
  type BenchProcessor,
  EMPTY_PATCH,
} from './patch.js'
export { closesLoop } from './routing.js'
export { SNAPSHOT_SLOTS } from './snapshots.js'
