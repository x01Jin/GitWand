import { describe, it, expect, beforeEach } from "vitest";
import { useFolderHistory } from "../useFolderHistory";

describe("useFolderHistory", () => {
  beforeEach(() => {
    const { history, clearHistory, removeFromHistory } = useFolderHistory();
    clearHistory();
    for (const entry of [...history.value]) {
      removeFromHistory(entry.path);
    }
  });

  it("extracts the repository folder name for Windows backslash paths", () => {
    const { history, addToHistory } = useFolderHistory();
    addToHistory("C:\\Users\\Alexander\\Documents\\dev\\GitWand");

    expect(history.value).toHaveLength(1);
    expect(history.value[0]?.name).toBe("GitWand");
    expect(history.value[0]?.path).toBe("C:\\Users\\Alexander\\Documents\\dev\\GitWand");
  });

  it("normalizes trailing slashes and backslashes without duplicating entries", () => {
    const { history, addToHistory } = useFolderHistory();
    addToHistory("C:\\Users\\Alexander\\Documents\\dev\\GitWand\\");
    addToHistory("C:\\Users\\Alexander\\Documents\\dev\\GitWand");

    expect(history.value).toHaveLength(1);
    expect(history.value[0]?.name).toBe("GitWand");
    expect(history.value[0]?.path).toBe("C:\\Users\\Alexander\\Documents\\dev\\GitWand");
  });

  it("extracts the repository folder name for POSIX paths", () => {
    const { history, addToHistory } = useFolderHistory();
    addToHistory("/repos/my-project/");

    expect(history.value).toHaveLength(1);
    expect(history.value[0]?.name).toBe("my-project");
    expect(history.value[0]?.path).toBe("/repos/my-project");
  });

  it("keeps pinned entries when clearing history", () => {
    const { history, addToHistory, togglePin, clearHistory } = useFolderHistory();
    addToHistory("C:\\dev\\PinnedRepo");
    addToHistory("C:\\dev\\TempRepo");
    togglePin("C:\\dev\\PinnedRepo");

    clearHistory();

    expect(history.value.map((e) => e.name)).toEqual(["PinnedRepo"]);
    expect(history.value[0]?.pinned).toBe(true);
  });
});
