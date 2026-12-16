export const width = 1280;
export const height = 720;
export type Geometry = { width: number; height: number };
export type Session = {
  id: string; dir: string; token: string; env: Record<string, string>;
  size?: Geometry; name?: string; backend?: "sway" | "tart"; inputVersion?: 1; accessibilityVersion?: 1;
  vm?: { project?: string; suspendable: boolean };
};
export type CreateOptions = {
  width?: string | number; height?: string | number; name?: string;
  image?: string; project?: string; suspendable?: boolean;
};

export function dimensions(options: CreateOptions = {}): Geometry {
  return { width: dimension(options.width ?? width), height: dimension(options.height ?? height) };
}

function dimension(value: string | number) {
  if (!/^\d+$/.test(String(value)) || Number(value) < 1 || Number(value) > 8192) {
    throw new Error("Width and height must be integer pixels from 1 to 8192");
  }
  return Number(value);
}

const named = /^[a-z][a-z0-9-]{0,29}$/;
const legacy = /^s-[a-zA-Z0-9]{6}$/;

export function namedId(name: string) {
  if (!named.test(name) || name.startsWith("n-") || name.startsWith("s-")) {
    throw new Error("Name must start with a lowercase letter, use 1–30 lowercase letters, digits or hyphens, and not start with s- or n-");
  }
  return `n-${name}`;
}

export function isId(id: string) {
  return legacy.test(id) || (id.startsWith("n-") && named.test(id.slice(2)));
}

export function canonicalId(reference: string) {
  if (isId(reference)) return reference;
  if (reference.startsWith("s-")) throw new Error("Invalid session ID");
  return namedId(reference);
}

export function publicSession(session: Session) {
  const { id, dir: directory, name, size } = session;
  return { id, directory, ...dimensions(size), ...(name && { name }) };
}

export interface Lifecycle {
  checkTools(): void;
  environment(dir: string, token: string): Record<string, string>;
  start(session: Session, signal: AbortSignal, options: CreateOptions): Promise<void>;
  stop(session: Session): Promise<void>;
  ready(session: Session): boolean;
  status(session: Session): Promise<void>;
  geometry(session: Session): Promise<Geometry>;
  resize(session: Session, size: Geometry): Promise<void>;
}
