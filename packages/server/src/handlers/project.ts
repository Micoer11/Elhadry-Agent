import { Project } from "@elhadry/core/project"
import { AbsolutePath } from "@elhadry/schema/schema"
import { FSUtil } from "@elhadry/util/fs-util"
import { Global } from "@elhadry/util/global"
import { Effect } from "effect"
import path from "node:path"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { InvalidRequestError, ProjectNotFoundError } from "@elhadry/protocol/errors"

const DEFAULT_PROJECT_NAME = "Elhadry Project"

export const ProjectHandler = HttpApiBuilder.group(Api, "server.project", (handlers) =>
  Effect.gen(function* () {
    const project = yield* Project.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service

    // Every client expects at least one project on first open. The directory is created on demand so a
    // brand-new server never leaves the web page or desktop window with an empty main area.
    const ensureDefaultProject = Effect.fnUntraced(function* () {
      const directory = path.join(global.home, "Documents", DEFAULT_PROJECT_NAME)
      yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.ignore)
      yield* project.resolve(AbsolutePath.make(directory), { persist: true }).pipe(Effect.ignore)
    })

    return handlers
      .handle(
        "project.list",
        Effect.fn(function* (ctx) {
          const rows = yield* project.list(ctx.query)
          if (rows.length > 0) return rows
          yield* ensureDefaultProject()
          return yield* project.list(ctx.query)
        }),
      )
      .handle("project.clone", (ctx) =>
        project
          .clone(ctx.payload)
          .pipe(Effect.mapError((error) => new InvalidRequestError({ message: error.message, kind: "clone" }))),
      )
      .handle("project.update", (ctx) =>
        project.update({ ...ctx.payload, projectID: ctx.params.projectID }).pipe(
          Effect.mapError(
            () =>
              new ProjectNotFoundError({
                projectID: ctx.params.projectID,
                message: `Project not found: ${ctx.params.projectID}`,
              }),
          ),
        ),
      )
  }),
)
