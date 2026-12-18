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
  if (ports.length === 0) {
    return null;
  }

  const targetSerial = normalizeIdToken(target.serialNumber);
  const targetVid = normalizeIdToken(target.vendorId);
  const targetPid = normalizeIdToken(target.productId);
  const targetLoc = normalizeIdToken(target.locationId);
  const targetPnp = normalizeIdToken(target.pnpId);
  const targetPath = preferSerialPath(target.path);

  if (targetSerial) {
    const serialMatch = ports.find((port) => {
      if (normalizeIdToken(port.serialNumber) !== targetSerial) {
        return false;
      }
      if (targetVid && port.vendorId && normalizeIdToken(port.vendorId) !== targetVid) {
        return false;
      }
      if (targetPid && port.productId && normalizeIdToken(port.productId) !== targetPid) {
        return false;
      }
      return true;
    });
    if (serialMatch) {
      return serialMatch;
    }
  }

  if (targetLoc) {
    const locMatch = ports.find(
      (port) =>
        normalizeIdToken(port.locationId) === targetLoc &&
        (!targetVid || !port.vendorId || normalizeIdToken(port.vendorId) === targetVid) &&
        (!targetPid || !port.productId || normalizeIdToken(port.productId) === targetPid),
    );
    if (locMatch) {
      return locMatch;
    }
  }

  if (targetPnp) {
    const pnpMatch = ports.find((port) => normalizeIdToken(port.pnpId) === targetPnp);
    if (pnpMatch) {
      return pnpMatch;
    }
  }

  const exactPathMatch = ports.find((port) => preferSerialPath(port.path) === targetPath);
  if (exactPathMatch) {
    return exactPathMatch;
  }

  if (targetVid && targetPid) {
    const vidPidMatches = ports.filter(
      (port) =>
        normalizeIdToken(port.vendorId) === targetVid &&
        normalizeIdToken(port.productId) === targetPid,
    );
    if (vidPidMatches.length === 1) {
      return vidPidMatches[0] ?? null;
    }
  }

  return null;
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
