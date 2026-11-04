# GPU power control

The system bar's **Turbo** toggle switches the host RTX 3090 between **Normal
(275 W)** and **Turbo (350 W)**. The lightning icon is gray in Normal mode and
pulses red in Turbo mode (steady red with reduced motion). Its tooltip shows the
limit read back from the GPU, including external changes. These are power limits; no voltage curve, memory
clock, model configuration or fan settings are changed. The model stays loaded.

Install the controller on the host, outside the toolbox:

```sh
sudo bash scripts/install-gpu-power.sh aristath
```

The installer enables `clara-gpu-power.service`, sets Normal immediately and on
each service start, and restricts its socket to the app user's primary group.
It enables NVIDIA persistence mode so the cap survives model unloads.
The installed Python helper and systemd unit are owned by root. Clara itself
does not receive sudo privileges or store administrator credentials.

The service selects exactly one RTX 3090 by its NVIDIA UUID and refuses ambiguous
or missing hardware. It accepts only `status`, `normal` and `turbo`; clients cannot
provide arbitrary commands, GPUs or power limits. Changes are verified by reading
the applied limit before success is reported. Turbo remains active until switched
off, the service restarts, or the host reboots. The service also restores Normal
on a graceful shutdown.

Clara reaches `/run/host/run/clara-gpu-power/control.sock` in a toolbox, or
`/run/clara-gpu-power/control.sock` natively. The authenticated metrics endpoint includes `gpuPower` when
the helper is reachable; `POST /api/system/gpu-power` accepts `{ "turbo": true }`
or `{ "turbo": false }`. The UI waits for the confirmed result and disables the
toggle while applying or while status is unavailable. Hosts without the helper
keep their normal telemetry and do not display a Turbo control.

The [Go telemetry client](../packages/system-telemetry) sends the fixed
`status`, `normal`, and `turbo` actions to the existing host socket and confirms
the returned limit before acknowledging a change. A lost reply does not trigger
another power-changing request; the next status read reports the actual state.
