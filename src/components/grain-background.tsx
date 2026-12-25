"use client";

import { useEffect, useRef } from "react";
import {
  ShaderMount,
  grainGradientFragmentShader,
  GrainGradientShapes,
  getShaderColorFromString,
  getShaderNoiseTexture,
} from "@paper-design/shaders";

/** The original Paper Grain Gradient shader, running behind the entire app. */
export default function GrainBackground() {
  const hostRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
    let shader: ShaderMount | undefined;
    let disposed = false;
    const noise = getShaderNoiseTexture();
    function mount() {
      if (disposed || !host) return;
      try {
        shader = new ShaderMount(
          host,
          grainGradientFragmentShader,
          {
            u_colorBack: getShaderColorFromString("#000000"),
            u_colors: ["#7300ff", "#eba8ff", "#00bfff", "#2b00ff"].map(getShaderColorFromString),
            u_colorsCount: 4,
            u_softness: 0.5,
            u_intensity: 0.5,
            u_noise: 0.25,
            u_shape: GrainGradientShapes.corners,
            u_noiseTexture: noise,
            u_fit: 1,
            u_scale: 1,
            u_rotation: 0,
            u_originX: 0.5,
            u_originY: 0.5,
            u_offsetX: 0,
            u_offsetY: 0,
            u_worldWidth: 0,
            u_worldHeight: 0,
          },
          undefined,
          reducedMotion.matches ? 0 : 1,
          0,
          1,
          921_600,
        );
      } catch {
        // The app remains readable on its solid black WebGL fallback.
        host.replaceChildren();
      }
    }
    let scrollTimer: ReturnType<typeof setTimeout> | undefined;
    let scrolling = false;
    function resumeSpeed() {
      scrolling = false;
      shader?.setSpeed(reducedMotion.matches ? 0 : 1);
    }
    function onScroll() {
      if (reducedMotion.matches || !shader) return;
      if (!scrolling) {
        scrolling = true;
        shader.setSpeed(0);
      }
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(resumeSpeed, 150);
    }
    function changeMotion() {
      shader?.setSpeed(reducedMotion.matches || scrolling ? 0 : 1);
    }
    if (noise && !noise.complete) noise.addEventListener("load", mount, { once: true });
    else mount();
    reducedMotion.addEventListener("change", changeMotion);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      disposed = true;
      clearTimeout(scrollTimer);
      noise?.removeEventListener("load", mount);
      reducedMotion.removeEventListener("change", changeMotion);
      document.removeEventListener("scroll", onScroll, { capture: true });
      shader?.dispose();
      host.replaceChildren();
    };
  }, []);
  return <div ref={hostRef} className="grain-background" aria-hidden="true" />;
}
