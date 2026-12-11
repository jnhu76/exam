import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { AdmissionSessionEndedPage } from "./AdmissionSessionEndedPage";

function renderPage() {
  return render(
    <MemoryRouter>
      <AdmissionSessionEndedPage />
    </MemoryRouter>,
  );
}

describe("AdmissionSessionEndedPage (#645)", () => {
  it("tells an account-less candidate the session ended and how to get back", () => {
    renderPage();

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "考试会话已结束",
    );
    // Ending the session is not a submission: the candidate must not believe
    // their answers were lost (or that they handed the paper in).
    expect(screen.getByText(/会话结束不等于交卷/)).toBeInTheDocument();
    expect(screen.getByText(/请联系考务人员/)).toBeInTheDocument();
  });

  it("offers no account login — a roster candidate has nothing to type there", () => {
    renderPage();

    expect(screen.queryByRole("form")).toBeNull();
    expect(screen.queryByLabelText("用户名")).toBeNull();
    expect(screen.queryByLabelText("密码")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
  });
});
