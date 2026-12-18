import { existsSync } from "node:fs";

import { SerialPort } from "serialport";

export interface SerialPortHardwareIdentity {
  path: string;
  vendorId?: string | undefined;
  productId?: string | undefined;
  serialNumber?: string | undefined;
  locationId?: string | undefined;
  pnpId?: string | undefined;
  manufacturer?: string | undefined;
  hardwareKey?: string | undefined;
}

export interface SerialPortInfo extends SerialPortHardwareIdentity {
  path: string;
  label: string;
}

function normalizeIdToken(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed.toLowerCase() : undefined;
}

export function buildPortHardwareKey(identity: Omit<SerialPortHardwareIdentity, "hardwareKey">): string {
  const serialNumber = normalizeIdToken(identity.serialNumber);
  const vendorId = normalizeIdToken(identity.vendorId);
  const productId = normalizeIdToken(identity.productId);
  const locationId = normalizeIdToken(identity.locationId);
  const pnpId = normalizeIdToken(identity.pnpId);

  if (serialNumber) {
    return `sn:${vendorId ?? "?"}:${productId ?? "?"}:${serialNumber}`;
  }

  if (locationId) {
    return `loc:${vendorId ?? "?"}:${productId ?? "?"}:${locationId}`;
  }

  if (pnpId) {
    return `pnp:${pnpId}`;
  }

  if (vendorId && productId) {
    return `vidpid:${vendorId}:${productId}`;
  }

  return `path:${identity.path}`;
}

export function findMatchingPort(
  ports: SerialPortInfo[],
  target: SerialPortHardwareIdentity,
): SerialPortInfo | null {
  const serial = normalizeIdToken(target.serialNumber);
  const location = normalizeIdToken(target.locationId);
  const pnp = normalizeIdToken(target.pnpId);
  const vid = normalizeIdToken(target.vendorId);
  const pid = normalizeIdToken(target.productId);

  // Never downgrade a known identity to a reused path or a shared USB model.
  const matches = ports.filter((port) => {
    if (vid && port.vendorId && normalizeIdToken(port.vendorId) !== vid) return false;
    if (pid && port.productId && normalizeIdToken(port.productId) !== pid) return false;
    if (serial) return normalizeIdToken(port.serialNumber) === serial;
    if (pnp) return normalizeIdToken(port.pnpId) === pnp;
    if (location) return normalizeIdToken(port.locationId) === location;
    return preferSerialPath(port.path) === preferSerialPath(target.path);
  });
  return matches.length === 1 ? matches[0]! : null;
}

export function preferSerialPath(path: string): string {
  if (process.platform !== "darwin" || !path.startsWith("/dev/tty.")) {
    return path;
  }

  const preferredPath = path.replace("/dev/tty.", "/dev/cu.");
  return existsSync(preferredPath) ? preferredPath : path;
}

export async function listPortInfos(): Promise<SerialPortInfo[]> {
  const ports = await SerialPort.list();

  return ports.map((port) => {
    const preferredPath = preferSerialPath(port.path);
    const vendorId = normalizeIdToken(port.vendorId);
    const productId = normalizeIdToken(port.productId);
    const serialNumber = port.serialNumber?.trim() || undefined;
    const locationId = port.locationId?.trim() || undefined;
    const pnpId = port.pnpId?.trim() || undefined;
    const manufacturer = port.manufacturer?.trim() || undefined;
    const meta = [
      manufacturer,
      vendorId && productId ? `${vendorId}:${productId}` : undefined,
    ]
      .filter(Boolean)
      .join(" | ");

    const identity: SerialPortHardwareIdentity = {
      path: preferredPath,
      ...(vendorId ? { vendorId } : {}),
      ...(productId ? { productId } : {}),
      ...(serialNumber ? { serialNumber } : {}),
      ...(locationId ? { locationId } : {}),
      ...(pnpId ? { pnpId } : {}),
      ...(manufacturer ? { manufacturer } : {}),
    };

    return {
      ...identity,
      hardwareKey: buildPortHardwareKey(identity),
      label: meta.length > 0 ? `${preferredPath}  ${meta}` : preferredPath,
    };
  });
}

export async function listPorts(): Promise<string[]> {
  const ports = await listPortInfos();
  return ports.map((port) => port.label);
}
