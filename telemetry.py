import asyncio
import shutil
import subprocess
import sys
from typing import Any, Callable, Coroutine, Dict, Optional

import psutil

# win no-console flag
NO_WIN = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0


class TelemetryPoller:
    # init sys stats poller
    def __init__(self, interval: float = 1.5) -> None:
        self.interval = interval
        self._running = False
        self._nvidia_smi: Optional[str] = shutil.which("nvidia-smi")
        # prime cpu pct baseline
        psutil.cpu_percent(interval=None)

    # read gpu load & temp via nvidia-smi
    def _read_gpu(self) -> Dict[str, Any]:
        if not self._nvidia_smi:
            return {"gpu_load": "N/A", "gpu_temp": "N/A", "gpu_avail": False}
        try:
            res = subprocess.run(
                [
                    self._nvidia_smi,
                    "--query-gpu=utilization.gpu,temperature.gpu",
                    "--format=csv,noheader,nounits",
                ],
                capture_output=True,
                text=True,
                timeout=1.0,
                creationflags=NO_WIN,
            )
            if res.returncode != 0 or not res.stdout.strip():
                return {"gpu_load": "N/A", "gpu_temp": "N/A", "gpu_avail": False}
            # parse first gpu line
            first_line = res.stdout.strip().splitlines()[0]
            parts = [p.strip() for p in first_line.split(",")]
            if len(parts) < 2:
                return {"gpu_load": "N/A", "gpu_temp": "N/A", "gpu_avail": False}
            return {
                "gpu_load": int(round(float(parts[0]))),
                "gpu_temp": int(round(float(parts[1]))),
                "gpu_avail": True,
            }
        except FileNotFoundError:
            self._nvidia_smi = None
            return {"gpu_load": "N/A", "gpu_temp": "N/A", "gpu_avail": False}
        except Exception:
            return {"gpu_load": "N/A", "gpu_temp": "N/A", "gpu_avail": False}

    # collect cpu, ram, gpu sync
    def collect_sync(self) -> Dict[str, Any]:
        try:
            cpu_pct = round(psutil.cpu_percent(interval=None), 1)
        except Exception:
            cpu_pct = 0.0

        try:
            vm = psutil.virtual_memory()
            ram_pct = round(vm.percent, 1)
            ram_used_gb = round(vm.used / (1024**3), 1)
            ram_total_gb = round(vm.total / (1024**3), 1)
        except Exception:
            ram_pct = 0.0
            ram_used_gb = 0.0
            ram_total_gb = 0.0

        gpu = self._read_gpu()
        return {
            "cpu": cpu_pct,
            "ram": ram_pct,
            "ram_detail": f"{ram_used_gb}/{ram_total_gb} GB",
            "gpu_load": gpu["gpu_load"],
            "gpu_temp": gpu["gpu_temp"],
            "gpu_avail": gpu["gpu_avail"],
        }

    # async bg loop pushing stats
    async def run(
        self,
        on_data: Callable[[Dict[str, Any]], Coroutine[Any, Any, None]],
        is_active: Optional[Callable[[], bool]] = None,
    ) -> None:
        self._running = True
        while self._running:
            try:
                # idle when no clients
                if is_active is not None and not is_active():
                    await asyncio.sleep(self.interval)
                    continue
                stats = await asyncio.to_thread(self.collect_sync)
                await on_data(stats)
            except asyncio.CancelledError:
                break
            except Exception:
                pass
            await asyncio.sleep(self.interval)

    # stop bg poller
    def stop(self) -> None:
        self._running = False
