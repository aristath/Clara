"""A quiet, locally animated face. It expresses a choice, not inferred private thoughts."""

import math
import random
import time


class Face:
    def __init__(self):
        self.started = time.monotonic()
        self.blink_at = self.started + random.uniform(3, 6)
        self.blink_until = 0

    def draw(self, area, cr, expression="calm", rest=False, energy=0):
        w, h = area.get_allocated_width(), area.get_allocated_height()
        cr.set_source_rgb(0.13, 0.12, 0.18)
        cr.paint()
        if rest:
            return False
        # Fit all facial features in the remaining stage in either orientation.
        width = min(w, h * 1.5)
        cr.translate((w - width) / 2, 0)
        w = width
        now = time.monotonic()
        t = now - self.started
        cr.translate(math.sin(t * 0.04) * w * 0.03, math.cos(t * 0.028) * h * 0.03)
        if now >= self.blink_at:
            self.blink_until = now + 0.16
            self.blink_at = now + random.uniform(3, 7)
        blink = now < self.blink_until
        cy = h * 0.43 + math.sin(t * 0.65) * h * 0.003
        eye_h = w * (0.035 if expression == "sleepy" else 0.075)
        if blink:
            eye_h = w * 0.006
        gaze_x = math.sin(t * 0.27) * w * 0.008
        gaze_y = math.sin(t * 0.19) * w * 0.004
        for index, cx in enumerate([w * 0.32, w * 0.68]):
            lift = -w * 0.018 if expression == "curious" and index == 1 else 0
            tilt = (-0.14 if index == 0 else 0.14) if expression == "happy" else 0
            cr.save()
            cr.translate(cx, cy + lift)
            cr.rotate(tilt)
            cr.scale(w * 0.105, eye_h)
            cr.arc(0, 0, 1, 0, math.tau)
            cr.set_source_rgb(0.92, 0.87, 0.94)
            cr.fill()
            cr.restore()
            if not blink:
                cr.set_source_rgb(0.39, 0.57, 0.54)
                cr.arc(cx + gaze_x, cy + lift + gaze_y, eye_h * 0.62, 0, math.tau)
                cr.fill()
                cr.set_source_rgb(0.15, 0.13, 0.22)
                cr.arc(cx + gaze_x, cy + lift + gaze_y, eye_h * 0.32, 0, math.tau)
                cr.fill()
                cr.set_source_rgba(1, 0.96, 1, 0.9)
                cr.arc(
                    cx + gaze_x - eye_h * 0.17,
                    cy + lift + gaze_y - eye_h * 0.22,
                    eye_h * 0.10,
                    0,
                    math.tau,
                )
                cr.fill()
            cr.set_line_width(w * 0.009)
            cr.set_line_cap(1)
            cr.set_source_rgb(0.67, 0.53, 0.72)
            brow_y = cy - w * 0.14 + lift
            cr.move_to(cx - w * 0.075, brow_y)
            cr.curve_to(
                cx - w * 0.025,
                brow_y - w * 0.014,
                cx + w * 0.025,
                brow_y - w * 0.014,
                cx + w * 0.075,
                brow_y + (w * 0.025 if expression == "thoughtful" else 0),
            )
            cr.stroke()
        cr.set_source_rgb(0.82, 0.71, 0.83)
        cr.set_line_width(w * 0.008)
        cr.set_line_cap(1)
        y = cy + w * 0.21
        smile = w * (0.07 if expression in ("happy", "playful") else 0.025)
        cr.move_to(w * 0.445, y)
        cr.curve_to(w * 0.48, y + smile, w * 0.52, y + smile, w * 0.555, y)
        cr.stroke()
        if energy > 0.04:
            cr.save()
            cr.translate(w * 0.5, y + smile * 0.4)
            cr.scale(w * 0.035, w * 0.045 * min(energy, 0.9))
            cr.arc(0, 0, 1, 0, math.tau)
            cr.set_source_rgb(0.08, 0.07, 0.12)
            cr.fill()
            cr.restore()
        return False
