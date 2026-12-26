// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ToastProvider, useToast } from "./Toast";

beforeEach(() => vi.useFakeTimers());
afterEach(() => { cleanup(); vi.useRealTimers(); });

function lanzar(opciones) {
  const Boton = () => { const toast = useToast(); return <button onClick={() => toast("MENSAJE", opciones)}>lanzar</button>; };
  render(<ToastProvider><Boton /></ToastProvider>);
  fireEvent.click(screen.getByText("lanzar"));
}
const pasar = (ms) => act(() => { vi.advanceTimersByTime(ms); });

test.each([
  ["por defecto", undefined, 4000],
  ["info", { type: "info" }, 4000],
  ["success", { type: "success" }, 4000],
  ["error", { type: "error" }, 6000],
  ["error con fijo: false", { type: "error", fijo: false }, 6000],
])("sin fijo (%s) se cierra solo a su tiempo", (_n, opciones, ms) => {
  lanzar(opciones);
  pasar(ms - 1);
  expect(screen.queryByText("MENSAJE")).not.toBeNull();
  pasar(1);
  expect(screen.queryByText("MENSAJE")).toBeNull();
});

test("con fijo sigue a los 60 s y se cierra con su botón", () => {
  lanzar({ type: "error", fijo: true });
  pasar(60000);
  expect(screen.queryByText("MENSAJE")).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Cerrar notificación" }));
  expect(screen.queryByText("MENSAJE")).toBeNull();
});
