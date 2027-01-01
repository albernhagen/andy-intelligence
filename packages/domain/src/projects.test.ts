import { InMemoryCodeHost, InMemoryWatchdogQueue, InMemoryWorkTracker } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectService, projectForRepo } from "./projects";

const repo = (fullName: string) => ({
  fullName,
  defaultBranch: "main",
  private: false,
  url: `https://github.com/${fullName}`,
});

describe("ProjectService", () => {
  let tracker: InMemoryWorkTracker;
  let host: InMemoryCodeHost;
  let service: ProjectService;

  beforeEach(() => {
    tracker = new InMemoryWorkTracker();
    host = new InMemoryCodeHost([repo("albernhagen/andy-intelligence")]);
    service = new ProjectService(tracker, host);
  });

  const rejects = (p: Promise<unknown>, code: string) =>
    expect(p).rejects.toMatchObject({ name: "DomainError", code });

  it.each(["agent:r1", "system"])(
    "GivenTheActor%s_WhenChangingSettings_ThenForbiddenAndNothingChanges",
    async (actor) => {
      await tracker.createProject({ name: "AI", key: "AI" });
      await rejects(
        service.update("ai", { paused: true }, { actor, email: "andy@example.com" }),
        "forbidden",
      );
      expect((await tracker.getProject("ai"))?.paused).toBe(false);
    },
  );

  it("GivenAndy_WhenHeMarksASetupStepDone_ThenItIsStoredWithWhoAndWhen", async () => {
    await tracker.createProject({ name: "AI", key: "AI" });
    const at = new Date("2026-11-25T12:00:00.000Z");
    const marking = new ProjectService(tracker, host, null, () => at);

    await marking.markSetupStep("ai", "reviewer_token", true, {
      actor: "user:andy",
      email: "andy@example.com",
    });

    expect((await tracker.getProject("ai"))?.setupMarks).toEqual({
      reviewer_token: { by: "andy@example.com", at: at.toISOString() },
    });
  });

  it("GivenAMarkedStep_WhenUnmarked_ThenTheMarkIsGone", async () => {
    await tracker.createProject({ name: "AI", key: "AI" });
    const by = { actor: "user:andy", email: "andy@example.com" };
    await service.markSetupStep("ai", "reviewer_token", true, by);

    await service.markSetupStep("ai", "reviewer_token", false, by);

    expect((await tracker.getProject("ai"))?.setupMarks).toEqual({});
  });

  it("GivenTheDeployStepMarked_WhenTheDeployKindChanges_ThenOnlyThatMarkIsCleared", async () => {
    await tracker.createProject({ name: "AI", key: "AI" });
    const by = { actor: "user:andy", email: "andy@example.com" };
    await service.markSetupStep("ai", "deploy_env", true, by);
    await service.markSetupStep("ai", "reviewer_token", true, by);
    const marks = async () => Object.keys((await tracker.getProject("ai"))!.setupMarks).sort();

    await service.update("ai", { deployKind: "none", paused: true }, by);
    expect(await marks()).toEqual(["deploy_env", "reviewer_token"]);

    await service.update("ai", { deployKind: "cloud-run" }, by);
    expect(await marks()).toEqual(["reviewer_token"]);
  });

  describe("own workflow (AI-1517)", () => {
    const by = { actor: "user:andy", email: "andy@example.com" };
    const REPO = "albernhagen/andy-intelligence";
    const FILE = "deploy-prod.yml";
    const own = { deployKind: "own-workflow", deployWorkflow: FILE } as const;
    const put = (on: unknown, file = FILE) =>
      host.files.set(`.github/workflows/${file}`, JSON.stringify({ on, jobs: {} }));
    const stored = async () => (await tracker.getProject("ai"))!;

    // JSON is YAML, so the fixtures need no YAML parser here.
    const withHost = (codeHost: InMemoryCodeHost | null) =>
      new ProjectService(
        tracker,
        codeHost,
        null,
        undefined,
        null,
        undefined,
        undefined,
        null,
        null,
        (text) => JSON.parse(text) as unknown,
      );

    beforeEach(async () => {
      await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
      service = withHost(host);
    });

    it("GivenAFileThatRunsOnPush_WhenSavedWithTheKindAndUrl_ThenAllThreeAreStored", async () => {
      put({ push: { branches: ["main"] } });
      const saved = await service.update("ai", { ...own, deployUrl: "https://medi.example" }, by);
      expect(saved).toMatchObject({ ...own, deployUrl: "https://medi.example" });
    });

    it.each([
      ["IsMissing", () => undefined, /has no \.github\/workflows\/deploy-prod\.yml on main/],
      ["RunsOnAnotherBranch", () => put({ push: { branches: ["dev"] } }), /run on push to main/],
      ["RunsByHandOnly", () => put("workflow_dispatch"), /run on push to main/],
      ["IsntYaml", () => host.files.set(`.github/workflows/${FILE}`, "{"), /can't be read as YAML/],
    ])("GivenAFileThat%s_WhenSaved_ThenRefusedWithTheReason", async (_, arrange, reason) => {
      arrange();
      for (const patch of [own, { deployWorkflow: FILE }]) {
        await expect(service.update("ai", patch, by)).rejects.toMatchObject({
          code: "invalid_field",
          message: expect.stringMatching(reason),
        });
      }
      expect(await stored()).toMatchObject({ deployKind: "none", deployWorkflow: null });
    });

    it("GivenNoFile_WhenTheKindIsPickedOrTheFileCleared_ThenRefused", async () => {
      await rejects(service.update("ai", { deployKind: "own-workflow" }, by), "invalid_field");
      put("push");
      await service.update("ai", own, by);
      await rejects(service.update("ai", { deployWorkflow: null }, by), "invalid_field");
      expect(await stored()).toMatchObject(own);
    });

    it("GivenASavedFileThatIsGone_WhenTheKindIsPickedAgain_ThenRefusedButLeavingItIsNot", async () => {
      put("push");
      await service.update("ai", own, by);
      host.files.clear();
      // Unrelated settings, the URL and leaving the kind read nothing on GitHub.
      await service.update("ai", { paused: true, deployUrl: "https://medi.example" }, by);
      await service.update("ai", { deployKind: "none" }, by);
      await rejects(service.update("ai", { deployKind: "own-workflow" }, by), "invalid_field");
    });

    it("GivenGitHubCantAnswer_WhenSaved_ThenRefusedAndNothingIsStored", async () => {
      await rejects(withHost(null).update("ai", own, by), "code_host_unavailable");
      await rejects(
        withHost(new InMemoryCodeHost([])).update("ai", own, by),
        "code_host_unavailable",
      );
      host.readFile = () => Promise.reject(new Error("HTTP 502"));
      await expect(service.update("ai", own, by)).rejects.toMatchObject({
        code: "code_host_unavailable",
        message: expect.stringContaining("HTTP 502"),
      });
      expect((await stored()).deployKind).toBe("none");
    });

    it("GivenAProjectWithNoRepo_WhenSaved_ThenRefused", async () => {
      await tracker.createProject({ name: "Ops", key: "OPS" });
      await rejects(service.update("ops", own, by), "invalid_field");
    });
  });

  it.each(["agent:r1", "system"])(
    "GivenTheActor%s_WhenMarkingASetupStep_ThenForbidden",
    async (actor) => {
      await tracker.createProject({ name: "AI", key: "AI" });
      await rejects(
        service.markSetupStep("ai", "reviewer_token", true, { actor, email: "x@example.com" }),
        "forbidden",
      );
    },
  );

  it("GivenAnInstalledRepo_WhenRegistered_ThenTheProjectStoresTheHostSpelling", async () => {
    const project = await service.register(
      {
        name: "andy-intelligence",
        key: "AI",
        repos: ["ALBERNHAGEN/Andy-Intelligence"],
      },
      "andy",
    );
    expect(project.repos).toEqual(["albernhagen/andy-intelligence"]);
    expect(await tracker.getProject("ai")).toEqual(project);
  });

  it("GivenARepoWithoutTheApp_WhenRegistered_ThenInvalidRepoAndNothingIsCreated", async () => {
    await rejects(
      service.register({ name: "x", key: "X", repos: ["albernhagen/other"] }, "andy"),
      "invalid_repo",
    );
    expect(await tracker.listProjects()).toEqual([]);
  });

  it("GivenAMalformedRepo_WhenRegistered_ThenInvalidRepo", async () => {
    await rejects(
      service.register({ name: "x", key: "X", repos: ["nope"] }, "andy"),
      "invalid_repo",
    );
  });

  it("GivenARepoOfAnotherProject_WhenRegistered_ThenRepoTaken", async () => {
    await service.register(
      { name: "a", key: "A", repos: ["albernhagen/andy-intelligence"] },
      "andy",
    );
    await rejects(
      service.register({ name: "b", key: "B", repos: ["Albernhagen/andy-intelligence"] }, "andy"),
      "repo_taken",
    );
  });

  it("GivenTheSameRepoTwice_WhenRegistered_ThenItIsStoredOnce", async () => {
    const project = await service.register(
      {
        name: "a",
        key: "A",
        repos: ["albernhagen/andy-intelligence", "albernhagen/Andy-Intelligence"],
      },
      "andy",
    );
    expect(project.repos).toEqual(["albernhagen/andy-intelligence"]);
  });

  it("GivenNoCodeHost_WhenRegistered_ThenReposAreOnlyFormatChecked", async () => {
    const local = new ProjectService(tracker, null);
    const project = await local.register({ name: "a", key: "A", repos: ["me/anything"] }, "andy");
    expect(project.repos).toEqual(["me/anything"]);
  });

  it("GivenRegisteredRepos_WhenTheProjectIsStored_ThenTheReposHookRunsOnceWithTheStoredProject", async () => {
    host.install(repo("albernhagen/web"));
    const calls: string[][] = [];
    const hooked = new ProjectService(
      tracker,
      host,
      null,
      undefined,
      null,
      undefined,
      undefined,
      async (project) => {
        expect(await tracker.getProject(project.id)).not.toBeNull();
        calls.push(project.repos);
      },
    );
    await hooked.register(
      { name: "a", key: "A", repos: ["albernhagen/andy-intelligence", "albernhagen/web"] },
      "andy",
    );
    await hooked.register({ name: "b", key: "B" }, "andy");
    expect(calls).toEqual([["albernhagen/andy-intelligence", "albernhagen/web"]]);
  });

  it("GivenARepoHookThatThrows_WhenRegistered_ThenTheProjectIsStillCreated", async () => {
    const hooked = new ProjectService(
      tracker,
      host,
      null,
      undefined,
      null,
      undefined,
      undefined,
      async () => {
        throw new Error("boom");
      },
    );
    const project = await hooked.register(
      { name: "a", key: "A", repos: ["albernhagen/andy-intelligence"] },
      "andy",
    );
    expect(await tracker.getProject(project.id)).toEqual(project);
  });

  describe("baseline PRs on the queue (AI-1088)", () => {
    const at = new Date("2026-12-22T10:00:00.200Z");
    const withQueue = () => {
      const opened: string[] = [];
      const hooked = new ProjectService(
        tracker,
        host,
        null,
        () => at,
        null,
        undefined,
        undefined,
        async (project) => void opened.push(project.id),
      );
      const queue = new InMemoryWatchdogQueue();
      hooked.setFollowUpQueue(queue);
      return { hooked, queue, opened };
    };

    it("GivenAQueue_WhenAProjectWithReposIsCreated_ThenItAnswersAndTheBaselinePrsAreQueued", async () => {
      const { hooked, queue, opened } = withQueue();
      const project = await hooked.register(
        { name: "a", key: "A", repos: ["albernhagen/andy-intelligence"] },
        "andy",
      );
      expect(opened).toEqual([]);
      expect([...queue.queued.values()]).toEqual([
        { kind: "baseline", projectId: project.id, at: "2026-12-22T10:00:02.000Z" },
      ]);
      expect(await hooked.finishRegistered(project.id)).toBe("opened");
      expect(opened).toEqual([project.id]);
    });

    it("GivenAQueue_WhenAProjectWithoutReposIsCreated_ThenNothingIsQueued", async () => {
      const { hooked, queue } = withQueue();
      await hooked.register({ name: "a", key: "A" }, "andy");
      expect(queue.queued.size).toBe(0);
    });

    it("GivenTheQueueFails_WhenAProjectIsCreated_ThenTheBaselinePrsOpenInline", async () => {
      const { hooked, queue, opened } = withQueue();
      vi.spyOn(queue, "scheduleCheck").mockRejectedValue(new Error("queue down"));
      vi.spyOn(console, "log").mockImplementation(() => {});
      const project = await hooked.register(
        { name: "a", key: "A", repos: ["albernhagen/andy-intelligence"] },
        "andy",
      );
      expect(opened).toEqual([project.id]);
    });

    it("GivenAGoneProject_WhenItsQueuedBaselineArrives_ThenNothingOpens", async () => {
      const { hooked, opened } = withQueue();
      expect(await hooked.finishRegistered("gone")).toBe("not_found");
      expect(opened).toEqual([]);
    });
  });

  it("GivenACreatedHook_WhenAnyProjectIsStored_ThenItRunsOnceWithTheStoredProject", async () => {
    const created: string[] = [];
    const hooked = new ProjectService(
      tracker,
      host,
      null,
      undefined,
      null,
      undefined,
      undefined,
      null,
      async (project) => {
        expect(await tracker.getProject(project.id)).not.toBeNull();
        created.push(project.key);
      },
    );
    await hooked.register({ name: "a", key: "A" }, "andy");
    await hooked.register(
      { name: "b", key: "B", repos: ["albernhagen/andy-intelligence"] },
      "andy",
    );
    expect(created).toEqual(["A", "B"]);
  });

  it("GivenACreatedHookThatThrows_WhenRegistered_ThenTheProjectIsStillCreated", async () => {
    const hooked = new ProjectService(
      tracker,
      host,
      null,
      undefined,
      null,
      undefined,
      undefined,
      null,
      async () => {
        throw new Error("boom");
      },
    );
    const project = await hooked.register({ name: "a", key: "A" }, "andy");
    expect(await tracker.getProject(project.id)).toEqual(project);
  });

  it("GivenNoRepos_WhenRegistered_ThenTheProjectIsCreated", async () => {
    expect((await service.register({ name: "a", key: "A" }, "andy")).repos).toEqual([]);
  });

  it("GivenANonOwner_WhenItRegistersAProject_ThenForbiddenAndNothingIsCreated", async () => {
    await expect(service.register({ name: "a", key: "A" }, "agent:run-1")).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(await tracker.listProjects()).toEqual([]);
  });
});

describe("projectForRepo", () => {
  it("GivenProjects_WhenLookedUpByRepo_ThenTheOwnerIsFoundCaseInsensitively", async () => {
    const tracker = new InMemoryWorkTracker();
    const a = await tracker.createProject({ name: "a", key: "A", repos: ["me/one"] });
    const projects = [a];
    expect(projectForRepo(projects, "ME/One")).toEqual(a);
    expect(projectForRepo(projects, "me/two")).toBeNull();
  });
});
