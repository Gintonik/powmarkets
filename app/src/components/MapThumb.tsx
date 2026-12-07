// The market's place on the POW Map: a server-rendered picture of the map at the resort, linking
// to the map. The credit line is the map's own (basemap, terrain, resort names, snowfall). No file yet: nothing shows.
import { useState } from "react";
import { IconExt } from "./Icons.tsx";

export function MapThumb({ href, src, resort }: { href: string; src: string; resort: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <figure className="map-thumb">
      <a href={href} target="_blank" rel="noopener noreferrer" aria-label={`${resort} on the POW Map (opens in a new tab)`}>
        {/* Eager, in a box sized before it loads: a lazy image here was never fetched on the live site (2026-12-04). */}
        <img src={src} alt="" width={1280} height={560} decoding="async" onError={() => setFailed(true)} />
        <span className="map-thumb-cta">
          See it on the POW Map <IconExt />
        </span>
      </a>
      <figcaption>
        <a href="https://openfreemap.org" target="_blank" rel="noopener noreferrer">
          OpenFreeMap
        </a>{" "}
        <a href="https://www.openmaptiles.org/" target="_blank" rel="noopener noreferrer">
          © OpenMapTiles
        </a>{" "}
        <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">
          © OpenStreetMap contributors
        </a>
        , OpenSkiMap · Terrain: Mapzen · Snowfall: ECMWF (CC BY 4.0)
      </figcaption>
    </figure>
  );
}
