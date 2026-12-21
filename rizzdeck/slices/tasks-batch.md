A **batch task** runs in a room of a subscription, and the room is free only in the windows of its room
plan. Mark it with `--batch-model <model> --room-estimate <share>` on `task create` or `task update`.
The model may be left out: the model of the first rule of the `batch` section of the configuration that
names the project of the task is taken, else the `default_model` of that section - a configuration that
names neither refuses the marking and says which key sets it. The model is checked against the models
that are served: quotapus first (`GET /v1/models`), then the registry of the tools of the machine - the
models quotapus wrote there the last time it answered, and the list may be outdated.
`quotapus` writes the room plan (`rattorney task plan <id> --json '<room plan>'`); the ready list holds a
batch task only while its plan includes the current window. A runner on a machine without quotapus asks with `rattorney task ready --ignore-room-plan`, which keeps the batch
tasks whatever their plan says.
