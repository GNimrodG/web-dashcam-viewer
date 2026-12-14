import { DateTime, IANAZone } from "luxon";

// This dashcam is configured to a fixed UTC+2 clock and does not adjust for DST.
// IANA Etc/GMT signs are intentionally reversed: Etc/GMT-2 means UTC+2.
export const DEFAULT_DASHCAM_TIME_ZONE = "Etc/GMT-2";

export function getDashcamTimeZone(): string {
  const configured = process.env.DASHCAM_TIME_ZONE?.trim();
  if (!configured) return DEFAULT_DASHCAM_TIME_ZONE;
  if (!IANAZone.isValidZone(configured)) {
    throw new Error(
      `DASHCAM_TIME_ZONE must be a valid IANA time zone, received: ${configured}`,
    );
  }
  return configured;
}

/** A licence plate as it is compared: letters and digits only, upper case. */
export function normalizePlate(plate: string): string {
  return plate.toUpperCase().replaceAll(/[^A-Z0-9]/g, "");
}

/**
 * The clock time zone of each car's camera, by licence plate, from
 * `DASHCAM_PLATE_TIME_ZONES` ("SUC290=Etc/GMT-1,ABC123=Europe/Budapest"): for
 * a camera whose clock is not on the default `DASHCAM_TIME_ZONE`.
 */
export function parsePlateTimeZones(
  value = process.env.DASHCAM_PLATE_TIME_ZONES,
): Map<string, string> {
  const zones = new Map<string, string>();
  for (const entry of (value ?? "").split(",")) {
    if (!entry.trim()) continue;
    const separator = entry.indexOf("=");
    const plate = normalizePlate(
      separator < 0 ? "" : entry.slice(0, separator),
    );
    const zone = separator < 0 ? "" : entry.slice(separator + 1).trim();
    if (!plate || !IANAZone.isValidZone(zone)) {
      throw new Error(
        `DASHCAM_PLATE_TIME_ZONES entries must look like PLATE=IANA/Zone, received: ${entry.trim()}`,
      );
    }
    zones.set(plate, zone);
  }
  return zones;
}

const PLATE_TIME_ZONES = parsePlateTimeZones();

/** The clock time zone set for the camera in the car with `plate`, if any. */
export function plateTimeZone(
  plate: string | undefined,
  zones: ReadonlyMap<string, string> = PLATE_TIME_ZONES,
): string | undefined {
  return plate ? zones.get(normalizePlate(plate)) : undefined;
}

export function parseDashcamFilenameTimeIso(
  parsed: { date?: string; time?: string },
  timeZone: string,
): string | undefined {
  if (!parsed.date || !parsed.time) return undefined;
  if (!/^\d{8}$/.test(parsed.date) || !/^\d{6}/.test(parsed.time)) {
    return undefined;
  }

  const value = DateTime.fromObject(
    {
      year: Number(parsed.date.slice(0, 4)),
      month: Number(parsed.date.slice(4, 6)),
      day: Number(parsed.date.slice(6, 8)),
      hour: Number(parsed.time.slice(0, 2)),
      minute: Number(parsed.time.slice(2, 4)),
      second: Number(parsed.time.slice(4, 6)),
    },
    { zone: timeZone },
  );

  if (!value.isValid) return undefined;
  return value.toUTC().toISO({ suppressMilliseconds: true }) || undefined;
}

export function parseDashcamPairIdTimeIso(
  pairId: string,
  timeZone: string,
): string | undefined {
  const [date, time] = pairId.split("_");
  return parseDashcamFilenameTimeIso({ date, time }, timeZone);
}
