// @vitest-environment jsdom
import { afterEach, expect, test } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import AvisoLegal from "./AvisoLegal";

afterEach(() => { cleanup(); localStorage.clear(); });

test("el aviso enlaza los textos, se cierra y no vuelve", () => {
  const primero = render(<AvisoLegal />);
  expect(screen.getByRole("link", { name: "Privacidad" }).getAttribute("href")).toBe("/privacidad");
  fireEvent.click(screen.getByRole("button", { name: "Cerrar aviso" }));
  expect(screen.queryByRole("complementary")).toBeNull();
  primero.unmount();
  render(<AvisoLegal />);
  expect(screen.queryByRole("complementary")).toBeNull();
});
