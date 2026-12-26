// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import AvisoLegal from "./AvisoLegal";

// Reloj fijo: el aviso caduca y las pruebas no pueden depender de la fecha real.
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-12-25T17:00:00Z")); });
afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers(); });

test("el aviso enlaza los textos, se cierra y no vuelve", () => {
  const primero = render(<AvisoLegal />);
  expect(screen.getByRole("link", { name: "Privacidad" }).getAttribute("href")).toBe("/privacidad");
  fireEvent.click(screen.getByRole("button", { name: "Cerrar aviso" }));
  expect(screen.queryByRole("complementary")).toBeNull();
  primero.unmount();
  render(<AvisoLegal />);
  expect(screen.queryByRole("complementary")).toBeNull();
});

// Hora de Colombia (UTC-5) escrita en UTC.
test.each([
  ["9-ene 23:59", "2027-01-10T04:59:00.000Z", true],
  ["último milisegundo del 9", "2027-01-10T04:59:59.999Z", true],
  ["10-ene 00:00", "2027-01-10T05:00:00.000Z", false],
  ["meses después", "2027-06-01T12:00:00.000Z", false],
])("%s", (_n, ahora, visible) => {
  vi.setSystemTime(new Date(ahora));
  render(<AvisoLegal />);
  expect(screen.queryByRole("complementary") !== null).toBe(visible);
  if (!visible) expect(document.body.style.paddingBottom).toBe("");
});
