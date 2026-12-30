import { unzlibSync } from "fflate";

export interface NetPolyline {
  edge: string;
  internal: boolean;
  width: number;
  length: number;
  points: Array<[number, number]>;
}

export interface IncidentEvent {
  kind: "exit" | "mid_lane" | "dual";
  target: string;
  scope: "edge" | "lane";
  capSpeed: number;
  startSec: number;
  endSec: number;
}

export interface NetMeta {
  nx: number;
  ny: number;
  xx: number[];
  yy: number[];
  lengths: Record<string, number>;
  specs: Record<string, { in: string[]; out: string[]; phases: string[] }>;
}

export interface ReplayHeader {
  schemaVersion: "3.0";
  evalVersion?: string;
  district?: string;
  diagnostics?: "observed/1";
  label: string;
  disrupted: boolean;
  meta: NetMeta;
  netPolylines: Record<string, NetPolyline>;
  junctionPolygons: Record<string, Array<[number, number]>>;
  connections: Array<{
    tl: string;
    from: string;
    to: string;
    via: string;
    dir: string;
    linkIndex: number;
  }>;
  incidentEvents: IncidentEvent[];
  scoreSummary: {
    cost?: number;
    mean_s?: number;
    tail_s?: number;
    car_s?: number;
    bus_s?: number;
    emerg_s?: number;
    people?: number;
    unfinished_people?: number;
  };
}

export interface VehiclePose {
  id: number;
  classByte: number; // 0..4 car tones, 10=bus30, 11=bus42, 12=bus54, 20=emerg
  x: number;         // SUMO x (m)
  y: number;         // SUMO y (m)
  thetaDeg: number;  // CW from +Y_north
  speedMps: number;
}

export interface PoseFrame {
  simSec: number;
  vehicles: VehiclePose[];
  byId: Map<number, VehiclePose>;
}

export interface DiagFrame {
  t: number;
  signals: Record<string, [number, number, number, number[]]>; // [phase, age, chosen, legal]
  links: Record<string, [number, number, number, number, number, number]>; // [spd30, occ30, heat, n, q, outside]
  outside: Record<string, number>;
  // [minimum confidence, queue change per second, bus riders, ambulances, ETA, left-turn occupancy, travel time, stale ticks]
  approaches?: Record<string,[number,number,number,number,number|null,number,number,number]>;
  constraints?: Record<string,[number,number]>;
}

export interface ReplayData {
  header: ReplayHeader;
  frames: PoseFrame[];
  diag: DiagFrame[];
}

export const MAGIC_BYTES = new Uint8Array([0x54, 0x52, 0x50, 0x4c, 0x02, 0x00]); // "TRPL\x02\x00"

export const MAX_REPLAY_BYTES=32*1024*1024;
const MAX_SECONDS=1680;
function check(ok:unknown,description:string):asserts ok {
  if (!ok) throw new Error("Invalid replay "+description);
}

function inflate(input:Uint8Array, max:number) {
  // Use a fixed output buffer so a small local file cannot expand without bound.
  const raw=unzlibSync(input,{out:new Uint8Array(max+1)});
  check(raw.length<=max && input.length>=6,"section size");
  // fflate decodes the zlib envelope without verifying its Adler-32 trailer.
  let a=1,b=0;
  for(let i=0;i<raw.length;i+=5552) {
    for(let k=i;k<Math.min(raw.length,i+5552);k++){ a+=raw[k]!; b+=a; }
    a%=65521; b%=65521;
  }
  const expected=new DataView(input.buffer,input.byteOffset+input.length-4,4).getUint32(0,false);
  check((((b<<16)|a)>>>0)===expected,"checksum");
  return raw;
}

const validId=(key:string)=>typeof key==="string" && /^[a-zA-Z0-9:_-]{1,92}$/.test(key) && !Object.hasOwn(Object.prototype,key);
const vector=(array:unknown,n:number)=>Array.isArray(array)&&array.length===n&&array.every(Number.isFinite);
const shape=(array:unknown,min:number)=> Array.isArray(array)&&array.length>=min&&array.length<=200&&array.every(
  p=>vector(p,2)&&Math.abs(p[0])<=3200&&Math.abs(p[1])<=3200);
const object=(v:unknown)=>v!=null&&typeof v==="object"&&!Array.isArray(v);
function dictionary(v:object,n:number){
  check(object(v)&&Object.keys(v).length<=n&&Object.keys(v).every(validId),"dictionary");
}
function validateHeader(h:ReplayHeader) {
  check(h?.schemaVersion==="3.0" && typeof h.label==="string" && h.label.length<=128 &&
      typeof h.disrupted==="boolean" && object(h.meta),"header");
  if(h.district!==undefined) check(typeof h.district==="string"&&/^[0-9a-f]{64}$/.test(h.district),"district");
  const m=h.meta;
  check([m.nx,m.ny].every(n=>Number.isInteger(n)&&n>=1&&n<=8)&&vector(m.xx,m.nx)&&vector(m.yy,m.ny),"dimensions");
  dictionary(m.specs,64);dictionary(m.lengths,400);dictionary(h.netPolylines,3000);dictionary(h.junctionPolygons,64);
  check(Object.values(m.lengths).every(n=>Number.isFinite(n)&&n>0&&n<3200),"road lengths");
  for(const [jid,spec] of Object.entries(m.specs)){
    check(shape(h.junctionPolygons[jid],3),"intersection polygon");
    for(const list of [spec.in,spec.out])check(Array.isArray(list)&&list.length===4&&list.every(k=>validId(k)&&Object.hasOwn(m.lengths,k)),"road index");
    check(Array.isArray(spec.phases)&&spec.phases.length===4&&spec.phases.every(v=>typeof v==="string"&&v.length<=64),"phases");
  }
  for(const p of Object.values(h.netPolylines)) {
    check(validId(p.edge)&&typeof p.internal==="boolean"&&Number.isFinite(p.width)&&p.width>0&&p.width<=30&&
      Number.isFinite(p.length)&&p.length>=0&&p.length<=3200&&shape(p.points,2),"lane");
  }
  check(Object.keys(h.junctionPolygons).length===Object.keys(m.specs).length,"polygon count");
  check(Array.isArray(h.incidentEvents)&&h.incidentEvents.length<=8,"incident count");
  for(const e of h.incidentEvents){
    check(["exit","mid_lane","dual"].includes(e.kind)&&["edge","lane"].includes(e.scope)&&validId(e.target)&&
      Number.isFinite(e.capSpeed)&&Number.isInteger(e.startSec)&&e.startSec>=0&&
      Number.isInteger(e.endSec)&&e.endSec<=MAX_SECONDS&&e.endSec>=e.startSec,"incident");
  }
  check(object(h.scoreSummary)&&Object.values(h.scoreSummary).every(Number.isFinite),"metrics");
}

function validateDecisions(h:ReplayHeader,rows:DiagFrame[]) {
  check(Array.isArray(rows)&&rows.length<=MAX_SECONDS/5,"decision count");
  const phase=(n:number)=>Number.isInteger(n)&&n>=0&&n<=3;
  for(const [idx,d] of rows.entries()){
    check(d?.t===idx*5,"decision order");
    dictionary(d.signals,64);dictionary(d.links,400);dictionary(d.outside,400);
    for(const [key,s] of Object.entries(d.signals)){
      check(Object.hasOwn(h.meta.specs,key)&&Array.isArray(s)&&s.length===4&&phase(s[0])&&
        Number.isFinite(s[1])&&phase(s[2])&&Array.isArray(s[3])&&s[3].length<=4&&s[3].every(phase)&&s[3].includes(s[2]),"signal");
    }
    for(const [key,row] of Object.entries(d.links))check(Object.hasOwn(h.meta.lengths,key)&&vector(row,6),"link");
    for(const [key,n] of Object.entries(d.outside))check(Object.hasOwn(h.meta.lengths,key)&&Number.isFinite(n)&&n>=0,"waiting count");
    if(d.approaches){
      dictionary(d.approaches,400);
      for(const row of Object.values(d.approaches))check(Array.isArray(row)&&row.length===8&&row.every((v,i)=>Number.isFinite(v)||i===4&&v===null),"approach");
    }
    if(d.constraints){
      dictionary(d.constraints,64);
      for(const row of Object.values(d.constraints))check(vector(row,2),"phase timing");
    }
  }
}

export function playable(data:ReplayData) {
  const count=Object.keys(data.header.meta.specs).length;
  check(count>0&&count===data.header.meta.nx*data.header.meta.ny&&Object.keys(data.header.netPolylines).length>0,"map");
  check(data.frames.length===MAX_SECONDS&&data.diag.length===MAX_SECONDS/5&&data.diag.every(d=>Object.keys(d.signals).length===count),"duration or missing signals");
  return data;
}

export function decodeReplayBytes(buffer: ArrayBuffer | Uint8Array): ReplayData {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  check(bytes.byteLength<=MAX_REPLAY_BYTES,"file size");
  if (bytes.byteLength < 18) throw new Error("Truncated TRPL v2 header");
  for (let i = 0; i < 6; i++) {
    if (bytes[i] !== MAGIC_BYTES[i]) throw new Error("Invalid TRPL v2 magic");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLen = view.getUint32(6, true);
  const poseLen = view.getUint32(10, true);
  const diagLen = view.getUint32(14, true);
  if (18 + headerLen + poseLen + diagLen !== bytes.byteLength) {
    throw new Error("TRPL v2 section length mismatch");
  }
  const dec = new TextDecoder("utf-8",{fatal:true});
  let off = 18;
  const header = JSON.parse(dec.decode(inflate(bytes.subarray(off, off + headerLen),4<<20))) as ReplayHeader;
  validateHeader(header);
  off += headerLen;
  const poseRaw = inflate(bytes.subarray(off, off + poseLen),24<<20);
  off += poseLen;
  const diag = JSON.parse(dec.decode(inflate(bytes.subarray(off, off + diagLen),24<<20))) as DiagFrame[];

  validateDecisions(header,diag);
  const poseView = new DataView(poseRaw.buffer, poseRaw.byteOffset, poseRaw.byteLength);
  const frames: PoseFrame[] = [];
  let pos = 0;
  while (pos < poseRaw.byteLength) {
    if (pos + 4 > poseRaw.byteLength) throw new Error("Truncated pose frame header");
    const simSec = poseView.getUint16(pos, true);
    const count = poseView.getUint16(pos + 2, true);
    check(simSec===frames.length+1 && simSec<=MAX_SECONDS && count<=4096,"frame order or size");
    pos += 4;
    if (pos + count * 11 > poseRaw.byteLength) throw new Error("Truncated pose frame body");
    const vehicles: VehiclePose[] = new Array(count);
    const byId = new Map<number, VehiclePose>();
    for (let i = 0; i < count; i++) {
      const base = pos + i * 11;
      const v: VehiclePose = {
        id: poseView.getUint16(base, true),
        classByte: poseView.getUint8(base + 2),
        x: poseView.getInt16(base + 3, true) / 10,
        y: poseView.getInt16(base + 5, true) / 10,
        thetaDeg: poseView.getUint16(base + 7, true) / 100,
        speedMps: poseView.getUint16(base + 9, true) / 100,
      };
      check(!byId.has(v.id)&&[0,1,2,3,4,10,11,12,20].includes(v.classByte)&&v.thetaDeg<360,"vehicle");
      vehicles[i] = v;
      byId.set(v.id, v);
    }
    pos += count * 11;
    frames.push({ simSec, vehicles, byId });
  }
  return { header, frames, diag };
}
