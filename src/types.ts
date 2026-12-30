export type LaneId = string;      // Opaque scrambled ID, e.g. "L_9f3a..."
export type EdgeId = string;      // Opaque scrambled ID, e.g. "E_4c1b..."
export type JunctionId = string;  // Opaque scrambled ID, e.g. "J_7e2d..."
export type VehicleId = string;   // Opaque scrambled ID, e.g. "T_1a8c..."
export type PhaseIndex = 0 | 1 | 2 | 3;
export type TurnKind = "straight" | "right" | "left";

export interface TopologyFrame {
  readonly schemaVersion: "3.0";
  readonly tick: 0;
  readonly edges: ReadonlyArray<{
    readonly edgeId: EdgeId;
    readonly lengthM: number;
    readonly freeSpeedMps: number;          // 13.89
    readonly isEntry: boolean;
    readonly isExit: boolean;
    readonly lanes: readonly [LaneId, LaneId, LaneId]; // [0:thru+right, 1:thru, 2:left]
  }>;
  readonly junctions: ReadonlyArray<{
    readonly junctionId: JunctionId;
    readonly incomingEdges: readonly EdgeId[];
    readonly outgoingEdges: readonly EdgeId[];
    readonly movements: ReadonlyArray<{
      readonly fromLane: LaneId;
      readonly toLane: LaneId;
      readonly fromEdge: EdgeId;
      readonly toEdge: EdgeId;
      readonly turn: TurnKind;
      readonly phase: PhaseIndex;           // C4-permuted movement-driven phase membership
    }>;
    readonly initialPhase: PhaseIndex;
    readonly minGreenSec: readonly [number, number, number, number]; // [15,10,15,10]
    readonly maxGreenSec: readonly [number, number, number, number]; // [45,30,45,30]
    readonly yellowSec: 2;
    readonly allRedSec: 3;
    readonly starveLimitSec: 150;
  }>;
}

export type LaneDeltaRecord =
  | {
      readonly laneId: LaneId;
      readonly revision: number;
      readonly dropped: true;
    }
  | {
      readonly laneId: LaneId;
      readonly revision: number;
      readonly dropped?: false;
      readonly vehicles: number;     // >= 0
      readonly halted: number;       // 0 <= halted <= vehicles
      readonly meanSpeedMps: number; // [0, 15.5]; freeSpeedMps when vehicles === 0
    };

export interface EdgeOutsideRecord {
  readonly edgeId: EdgeId;
  readonly revision: number;
  readonly outsidePeople: number; // >= 0, strict edge-level aggregate (no route info)
}

export interface TransitEvent {
  readonly vehicleId: VehicleId;
  readonly kind: "bus" | "emerg";
  readonly revision: number;
  readonly laneId: LaneId | null; // null = left link / exited network
  readonly positionM: number;     // distance from start of laneId (0 when null)
  readonly people: number;        // bus: 30|42|54; emerg: 80
}

export interface WireTickFrame {
  readonly tick: number;          // 0, 5, 10, ..., 1675
  readonly generation: number;    // increments on full resync
  readonly full: boolean;
  readonly laneDeltas: readonly LaneDeltaRecord[];
  readonly outsideDeltas: readonly EdgeOutsideRecord[];
  readonly transitEvents: readonly TransitEvent[];
  readonly signals: ReadonlyArray<{
    readonly junctionId: JunctionId;
    readonly phase: PhaseIndex;
    readonly ageSec: number;      // -5 during transition; 0..45 during green
    readonly legalPhases: readonly PhaseIndex[];
  }>;
}

// --- M1 Output Contract ---
export interface M1LaneState {
  readonly vehicles: number;
  readonly halted: number;
  readonly rawSpeedMps: number;
  readonly ewmaSpeedMps: number;      // alpha=0.35
  readonly occupancy: number;         // clamp(vehicles / (lengthM / 7.5), 0, 1)
  readonly queueVelocity15s: number;  // (halted[t] - halted[t-15]) / 15.0 (veh/s)
  readonly staleTicks: number;        // 0..3; >3 resets to 0/0/freeSpeed
  readonly confidence: number;        // exp(-0.35 * staleTicks), or 0 if staleTicks > 3
}
export interface M1Output {
  readonly tick: number;
  readonly lanes: Readonly<Record<LaneId, M1LaneState>>;
  readonly outsidePeopleByEdge: Readonly<Record<EdgeId, number>>;
}

// --- M2 Output Contract ---
export interface M2LaneSummary {
  readonly extraBusPassengers: number;   // sum(people - 1) for buses currently on laneId
  readonly busCount: number;
  readonly emergencyCount: number;
  readonly minEmergencyEtaSec: number | null; // null if emergencyCount === 0
}
export interface M2Output {
  readonly tick: number;
  readonly byLane: Readonly<Record<LaneId, M2LaneSummary>>;
}

// --- M3 Output Contract ---
export interface M3Graph {
  readonly edgeLanes: Readonly<Record<EdgeId, readonly [LaneId, LaneId, LaneId]>>;
  readonly edgeLengthM: Readonly<Record<EdgeId, number>>;
  readonly isEntryEdge: Readonly<Record<EdgeId, boolean>>;
  readonly isExitEdge: Readonly<Record<EdgeId, boolean>>;
  readonly laneLengthM: Readonly<Record<LaneId, number>>;
  readonly laneCapacityVeh: Readonly<Record<LaneId, number>>;      // max(1, lengthM / 7.5)
  readonly edgeCapacityPerLane: Readonly<Record<EdgeId, number>>;
  readonly isPinchEdge: Readonly<Record<EdgeId, boolean>>;        // edgeCapacityPerLane <= 15
  readonly downstream1Hop: Readonly<Record<LaneId, readonly EdgeId[]>>; // ordered [straight, right] or [left], [] for exit
  readonly nextStraightEdge: Readonly<Record<EdgeId, EdgeId | null>>;   // 1-hop straight continuation
  readonly corridors: ReadonlyArray<readonly EdgeId[]>;           // maximal straight chains (incl. entry & exit, len >= 2)
  readonly freeFlowTravelSec: Readonly<Record<EdgeId, number>>;   // edgeLengthM / freeSpeedMps
}

// --- M4 Output Contract ---
export interface M4JunctionStatus {
  readonly junctionId: JunctionId;
  readonly phase: PhaseIndex;
  readonly ageSec: number;
  readonly legalPhases: readonly PhaseIndex[];
  readonly remainingMaxGreenSec: number;
  readonly nextSwitchableTick: number;
}
export interface M4Output {
  readonly tick: number;
  readonly byJunction: Readonly<Record<JunctionId, M4JunctionStatus>>;
}
export type JointAction = Readonly<Record<JunctionId, PhaseIndex>>;

// --- Canonical Exported Module Signatures (M1–M5) ---
export interface TelemetryModule { update(frame: WireTickFrame): M1Output; }
export interface TransitModule { update(frame: WireTickFrame, m1: Readonly<M1Output>): M2Output; }
export interface SafetyModule {
  inspect(frame: WireTickFrame): M4Output;
  clamp(frame: WireTickFrame, proposed: JointAction): JointAction;
}
export interface PolicyModule {
  decide(tick: number, m1: Readonly<M1Output>, m2: Readonly<M2Output>, m4: Readonly<M4Output>): JointAction;
}
// Required named exports per file:
// src/telemetry.ts : export function createTelemetry(topology: TopologyFrame): TelemetryModule
// src/transit.ts   : export function createTransitTracker(topology: TopologyFrame): TransitModule
// src/topology.ts  : export function buildGraph(topology: TopologyFrame): M3Graph
//                    export function computeDynamicOffsets(graph: Readonly<M3Graph>, m1: Readonly<M1Output>): Readonly<Record<EdgeId, number>>
// src/safety.ts    : export function createSafety(topology: TopologyFrame): SafetyModule
// src/policy.ts    : export function createPolicy(topology: TopologyFrame, m3: Readonly<M3Graph>): PolicyModule
