import { useSyncExternalStore } from "react";
import { Button, Select } from "../components/controls.js";
import type { CatalogItem } from "../receipt-editor/client.js";
import type { OpeningSession } from "./opening-session.js";
const groupLabel = (group: "flowers" | "packaging" | null) =>
  group === null ? "не назначена" : group === "flowers" ? "цветы" : "упаковка";
export function OpeningPage({
  session,
  selected,
}: {
  session: OpeningSession["actions"];
  selected: CatalogItem | null;
}) {
  const state = useSyncExternalStore(
      session.subscribe,
      () => session.snapshot,
      () => session.snapshot,
    ),
    lease = session.lease;
  if (!lease) return null;
  const run = (f: () => void) => {
    if (session.lease === lease && session.snapshot === state) f();
  };
  return (
    <section aria-labelledby="opening-heading">
      <h3 id="opening-heading">Первичная ревизия</h3>
      {["ready", "applied"].includes(state.phase) && (
        <>
          {state.phase === "applied" && <p role="status">Акт сохранён.</p>}
          <Button onClick={() => run(() => session.start(lease))}>
            Начать ревизию
          </Button>
        </>
      )}
      <Button
        tone="quiet"
        disabled={state.phase === "saving" || state.coverage.phase === "loading"}
        onClick={() => run(() => void session.loadCoverage(lease))}
      >
        Показать охват ревизии
      </Button>
      <div role="status">
        {state.coverage.phase === "loading" && <p>Проверяем охват…</p>}
        {state.coverage.phase === "ready" && (
          <>
            {state.coverage.hasSalesWithUnknownStockUsage && (
              <p>В истории точки есть продажи в режиме внедрения с неизвестным складским расходом.</p>
            )}
            <ul>
              {state.coverage.groups.map(({ group, classified, opened }) => (
                <li key={group}>
                  <strong>{group === "flowers" ? "Цветы" : "Упаковка"}</strong>
                  {" · "}Позиций в группе {classified}{" · "}Из них с актом {opened}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      {state.coverage.phase === "error" && (
        <p role="alert">Не удалось загрузить охват ревизии.</p>
      )}
      {state.phase === "loading" && <p role="status">Проверка товара…</p>}
      {state.phase === "saving" && <p role="status">Сохранение…</p>}
      {state.phase === "unknown" && (
        <>
          <p role="alert">
            Результат не подтверждён. Повторите ту же отправку.
          </p>
          <Button onClick={() => run(() => void session.retry(lease))}>
            Повторить отправку
          </Button>
        </>
      )}
      {state.phase === "editing" && (
        <>
          <label htmlFor="opening-group">Группа</label>
          <Select
            id="opening-group"
            value={state.group}
            disabled={state.lines.length > 0}
            options={[
              { value: "", label: "Выберите группу", disabled: true },
              { value: "flowers", label: "Цветы" },
              { value: "packaging", label: "Упаковка" },
            ]}
            onChange={(v) =>
              run(() => session.group(v as "flowers" | "packaging", lease))
            }
          />
          <Button
            disabled={!state.group || !selected}
            onClick={() =>
              run(() => {
                if (selected) void session.select(selected, lease);
              })
            }
          >
            Проверить выбранный товар
          </Button>
          {state.selected && state.classification && (
            <div>
              <p>
                {state.selected.name}:{" "}
                {state.classification.group === null
                  ? "группа не назначена"
                  : state.classification.group === "flowers"
                    ? "цветы"
                    : "упаковка"}
              </p>
              {state.classification.group !== state.group && (
                <Button
                  disabled={!state.classification.canChange}
                  onClick={() => run(() => session.classify(lease))}
                >
                  {state.classification.group === null
                    ? "Назначить выбранную группу"
                    : "Изменить группу"}
                </Button>
              )}
              {state.classification.group === state.group && (
                <Button
                  disabled={!state.classification.canOpen}
                  onClick={() => run(() => session.add(lease))}
                >
                  Добавить в акт
                </Button>
              )}
              {state.classification.group !== null &&
                state.classification.group !== state.group && (
                  <p role="alert">Товар относится к другой группе.</p>
                )}
            </div>
          )}
          {state.lines.map((line) => (
            <div key={line.productId}>
              <strong>{line.name}</strong>
              <label htmlFor={"opening-quantity-" + line.productId}>
                Фактическое количество
              </label>
              <input
                id={"opening-quantity-" + line.productId}
                inputMode="numeric"
                value={line.actual}
                onChange={(e) =>
                  run(() =>
                    session.edit(
                      line.productId,
                      "actual",
                      e.target.value,
                      lease,
                    ),
                  )
                }
              />
              <label htmlFor={"opening-price-" + line.productId}>
                Цена продажи, ₽
              </label>
              <input
                id={"opening-price-" + line.productId}
                inputMode="decimal"
                value={line.price}
                onChange={(e) =>
                  run(() =>
                    session.edit(
                      line.productId,
                      "price",
                      e.target.value,
                      lease,
                    ),
                  )
                }
              />
              <Button
                tone="quiet"
                onClick={() => run(() => session.remove(line.productId, lease))}
              >
                Убрать {line.name}
              </Button>
            </div>
          ))}
          {state.issue && <p role="alert">{state.issue}</p>}
          <Button
            disabled={!state.lines.length}
            onClick={() => run(() => session.prepare(lease))}
          >
            Проверить акт
          </Button>
          <Button tone="quiet" onClick={() => run(() => session.cancel(lease))}>
            Отменить черновик
          </Button>
        </>
      )}
      {state.phase === "confirming" && state.proposal && (
        <>
          <p>
            {state.proposal.kind === "classify"
              ? `Товар: ${state.selected?.name}. Группа: ${groupLabel(state.classification?.group ?? null)} → ${groupLabel(state.proposal.group)}.`
              : "Подтвердить первичную ревизию?"}
          </p>
          {state.proposal.kind === "confirm" && (
            <ul>
              {state.lines.map((x) => (
                <li key={x.productId}>
                  {x.name}: {x.actual} · {x.price} ₽
                </li>
              ))}
            </ul>
          )}
          <Button onClick={() => run(() => void session.send(lease))}>
            Подтвердить
          </Button>
          <Button tone="quiet" onClick={() => run(() => session.back(lease))}>
            Назад
          </Button>
        </>
      )}
    </section>
  );
}
