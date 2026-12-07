// YES price from market open to now, small, for the home featured card. Glacier area and line,
// the current price at the end, the opening price faint, and the change today as a chip (green up, red down: a
// price move is where the brand allows them).
import { formatCents } from "../lib/money.ts";
import { sparkModel } from "../lib/spark.ts";

export function PriceSpark({ history, nowS, priceBps }: { history: readonly (readonly [number, number])[]; nowS: number; priceBps: number }) {
  const model = sparkModel(history, nowS, priceBps);
  if (!model) return null;
  return (
    <div className="spark">
      <div className="spark-h">
        <span className="spark-k">YES price</span>
        <span className="spark-now mono">{formatCents(model.nowBps, true)}</span>
        {model.change && (
          <span className={`spark-chg ${model.change.cents > 0 ? "up" : model.change.cents < 0 ? "dn" : ""}`}>
            <span className="mono">
              {model.change.cents > 0 ? "+" : model.change.cents < 0 ? "−" : "±"}
              {Math.abs(model.change.cents)}¢
            </span>{" "}
            {model.change.since}
          </span>
        )}
      </div>
      <div className="spark-box">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <path className="spark-area" d={model.area} />
          <path className="spark-line" d={model.line} vectorEffect="non-scaling-stroke" />
        </svg>
        <span className="spark-dot" style={{ top: `${model.dot.y}%` }} />
        <span className="spark-open mono">opened {formatCents(model.startBps, true)}</span>
      </div>
    </div>
  );
}
