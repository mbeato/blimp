type Device = { origin: string; token: string };
export function saveDevice(device: Device | null): Promise<void>;
export function loadDevice(): Promise<Device | null>;
