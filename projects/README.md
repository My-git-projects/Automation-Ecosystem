# projects/

One folder per testing project. Each holds the project's base file and its network captures.

```
projects/
  projects-index.csv            list of all projects
  _template/                    copied by `new`
  <project>/
    project-info.csv            links + credentials (open in Excel); the base file for the project
    har/                        .har files for this project
```

## project-info.csv
Columns: Category, Key, Value, Notes, Last Updated. Keep the header row; add rows freely.
Specs read it through `scripts/project-info.js`; environment variables (e.g. BDL_EMAIL) override it.

In a spec, after a credential changes (password reset, new user, rotated token):
```ts
const { set } = require('../scripts/project-info');
set('bdl-fleet-management', 'bdl_password', newPassword, 'changed by <spec name>');
```
The row's Value and Last Updated are rewritten. A key that does not exist yet is added.
Close the file in Excel first; Windows locks it while it is open and the update will fail with a clear message.

## Commands (run from the repo root)
```
node scripts/project-info.js new <project>            create folder, project-info.csv, har/, index row
node scripts/project-info.js har <project> <file.har> move a HAR into the project's har/ folder
node scripts/project-info.js get <project> <key>
node scripts/project-info.js set <project> <key> <value> [notes]
```

## Safety
project-info.csv files and har/ contents are git-ignored. HAR files contain live tokens and passwords, so do not share them.
