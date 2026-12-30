import _ from "lodash"

import { BufferLocation, EstimateDirection, Property } from "@/enums"
import type {
  IBlocksStats,
  IOBuffers,
  IPlan,
  IPlanContent,
  IPlanning,
  IPlanStats,
  ISerialization,
  JIT,
  SortGroups,
  Worker,
} from "@/interfaces"
import { Node } from "@/interfaces"
import { splitBalanced } from "@/services/help-service"

interface NodeElement {
  node: Node
  subelementType?: string
  name?: string
}

interface JitElement {
  node: object
}

type recurseItemType = Array<[Node, recurseItemType]>

// Drop quotes that wrap a whole copied line, and a single unmatched trailing
// ". Keep a closing quote that belongs to an identifier.
function normalizeTextPlanLine(line: string): string {
  const wrapped = /^(\s*)(["'])(.*)\2\s*$/.exec(line)
  if (wrapped) {
    return wrapped[3]
  }
  if (hasDanglingTrailingQuote(line)) {
    line = line.replace(/"\s*$/, "")
  }
  return line.replace(/^\s*"/, "")
}

function hasDanglingTrailingQuote(line: string): boolean {
  const trimmed = line.replace(/\s*$/, "")
  if (!trimmed.endsWith('"')) {
    return false
  }
  let inQuote = false
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== '"') {
      continue
    }
    // "" inside a quoted identifier is an escaped quote, not a closer.
    if (inQuote && trimmed[i + 1] === '"') {
      i++
      continue
    }
    inQuote = !inQuote
  }
  return inQuote
}

export class PlanService {
  private nodeId = 0
  private flat: Node[] = []

  private recurse(nodes: Node[]): recurseItemType {
    return _.map(nodes, (node) => [node, this.recurse(node[Property.PLANS])])
  }

  public createPlan(
    planName: string,
    planContent: IPlanContent,
    planQuery: string,
  ): IPlan {
    // remove any extra white spaces in the middle of query
    // (\S) start match after any non-whitespace character => group 1
    // (?!$) don't start match after end of line
    // (\s{2,}) group of 2 or more white spaces
    // '$1 ' reuse group 1 and and a single space
    planQuery = planQuery.replace(/(\S)(?!$)(\s{2,})/gm, "$1 ")

    const plan: IPlan = {
      id: Property.PEV_PLAN_TAG + new Date().getTime().toString(),
      name: planName || "plan created on " + new Date().toDateString(),
      createdOn: new Date(),
      content: planContent,
      query: planQuery,
      planStats: {} as IPlanStats,
      ctes: [],
      isAnalyze: _.has(planContent.Plan, Property.ACTUAL_ROWS),
      isVerbose: this.findOutputProperty(planContent.Plan),
    }

    this.nodeId = 1
    this.flat = []
    this.processNode(planContent.Plan, plan)

    if (planContent.Planning) {
      this.calculateIoTimingsAverage(planContent.Planning)
    }

    this.flat = this.flat.concat(
      _.flattenDeep(this.recurse([plan.content.Plan as Node])),
    )
    _.each(plan.ctes, (cte) => {
      this.flat = this.flat.concat(_.flattenDeep(this.recurse([cte as Node])))
    })

    this.fixCteScansDuration(plan)
    this.fixCteScansIoAndBuffers(plan)
    this.fixInitPlanUsageDuration(plan)
    this.calculateMaximums(plan)
    return plan
  }

  public isCTE(node: Node) {
    return (
      node[Property.PARENT_RELATIONSHIP] === "InitPlan" &&
      _.startsWith(node[Property.SUBPLAN_NAME], "CTE")
    )
  }

  // recursively walk down the plan to compute various metrics
  public processNode(node: Node, plan: IPlan) {
    node.nodeId = this.nodeId++
    this.calculatePlannerEstimate(node)

    _.each(node[Property.PLANS], (child) => {
      // Disseminate workers planned info to parallel nodes (ie. Gather children)
      if (
        !this.isCTE(child) &&
        child[Property.PARENT_RELATIONSHIP] !== "InitPlan" &&
        child[Property.PARENT_RELATIONSHIP] !== "SubPlan"
      ) {
        child[Property.WORKERS_PLANNED_BY_GATHER] =
          node[Property.WORKERS_PLANNED] ||
          node[Property.WORKERS_PLANNED_BY_GATHER]
        child[Property.WORKERS_LAUNCHED_BY_GATHER] =
          node[Property.WORKERS_LAUNCHED] ||
          node[Property.WORKERS_LAUNCHED_BY_GATHER]
      }
      if (this.isCTE(child)) {
        plan.ctes.push(child)
      }
      this.processNode(child, plan)
    })

    _.remove(node[Property.PLANS], (child) => this.isCTE(child))

    // calculate exclusives after processing child nodes so that exclusive duration
    // takes loops into account
    this.calculateExclusives(node)
    this.calculateBuffersIOExclusives(node)
    this.calculateIoTimingsAverage(node as unknown as IOBuffers)
    this.convertNodeType(node)
  }

  public calculateMaximums(plan: IPlan) {
    const largest = _.maxBy(this.flat, Property.ACTUAL_ROWS_REVISED)
    if (largest) {
      plan.content.maxRows = largest[Property.ACTUAL_ROWS_REVISED] as number
    }

    const costliest = _.maxBy(this.flat, Property.EXCLUSIVE_COST)
    if (costliest) {
      plan.content.maxCost = costliest[Property.EXCLUSIVE_COST] as number
    }

    const totalCostliest = _.maxBy(this.flat, Property.TOTAL_COST)
    if (totalCostliest) {
      plan.content.maxTotalCost = totalCostliest[Property.TOTAL_COST] as number
    }

    const slowest = _.maxBy(this.flat, Property.EXCLUSIVE_DURATION)
    if (slowest) {
      plan.content.maxDuration = slowest[Property.EXCLUSIVE_DURATION] as number
    }

    if (!plan.content.maxBlocks) {
      plan.content.maxBlocks = {} as IBlocksStats
    }

    function sumShared(o: Node): number {
      return (
        (o[Property.EXCLUSIVE_SHARED_HIT_BLOCKS] as number) +
        (o[Property.EXCLUSIVE_SHARED_READ_BLOCKS] as number) +
        (o[Property.EXCLUSIVE_SHARED_DIRTIED_BLOCKS] as number) +
        (o[Property.EXCLUSIVE_SHARED_WRITTEN_BLOCKS] as number)
      )
    }
    const highestShared = _.maxBy(this.flat, (o) => {
      return sumShared(o)
    }) as Node
    if (highestShared && sumShared(highestShared)) {
      plan.content.maxBlocks[BufferLocation.shared] = sumShared(highestShared)
    }

    function sumTemp(o: Node): number {
      return (
        (o[Property.EXCLUSIVE_TEMP_READ_BLOCKS] as number) +
        (o[Property.EXCLUSIVE_TEMP_WRITTEN_BLOCKS] as number)
      )
    }
    const highestTemp = _.maxBy(this.flat, (o) => {
      return sumTemp(o)
    }) as Node
    if (highestTemp && sumTemp(highestTemp)) {
      plan.content.maxBlocks[BufferLocation.temp] = sumTemp(highestTemp)
    }

    function sumLocal(o: Node) {
      return (
        (o[Property.EXCLUSIVE_LOCAL_HIT_BLOCKS] as number) +
        (o[Property.EXCLUSIVE_LOCAL_READ_BLOCKS] as number) +
        (o[Property.EXCLUSIVE_LOCAL_DIRTIED_BLOCKS] as number) +
        (o[Property.EXCLUSIVE_LOCAL_WRITTEN_BLOCKS] as number)
      )
    }
    const highestLocal = _.maxBy(this.flat, (o) => {
      return sumLocal(o)
    })
    if (highestLocal && sumLocal(highestLocal)) {
      plan.content.maxBlocks[BufferLocation.local] = sumLocal(highestLocal)
    }

    if (!plan.content.maxIo) {
      plan.content.maxIo = 0
    }
    function sumIo(o: Node) {
      return (
        (o[Property.EXCLUSIVE_SUM_IO_READ_TIME] as number) +
        (o[Property.EXCLUSIVE_SUM_IO_WRITE_TIME] as number)
      )
    }
    const highestIo = _.maxBy(this.flat, (o) => {
      return sumIo(o)
    })
    if (highestIo && sumIo(highestIo)) {
      plan.content.maxIo = sumIo(highestIo)
    }

    const highestEstimateFactor = _.max(
      _.map(this.flat, (node) => {
        const f = node[Property.PLANNER_ESTIMATE_FACTOR]
        if (f !== Infinity) {
          return f
        }
      }),
    ) as number
    plan.content.maxEstimateFactor = highestEstimateFactor * 2 || 1
  }

  public setParentRelationship(node: Node, parent: Node | null, index: number) {
    // Set the "Parent Relationship" field given parent and siblings
    _.each(node[Property.PLANS], (child, index) => {
      this.setParentRelationship(child, node, index)
    })
    // Root node doesn't have any relationship set
    // Also don't overwrite already set parent relationship
    if (!parent || node[Property.PARENT_RELATIONSHIP]) {
      return
    }
    const t = parent[Property.NODE_TYPE]
    let r = "Outer"
    if (["Nested Loop", "Hash Join", "Merge Join"].includes(t)) {
      r = index == 0 ? "Outer" : "Inner"
    } else if (["Append", "MergeAppend", "BitmapAnd", "BitmapOr"].includes(t)) {
      r = "Member"
    } else if (t == "Subquery Scan") {
      r = "Subquery"
    }
    node[Property.PARENT_RELATIONSHIP] = r
  }

  public calculateExclusives(node: Node) {
    // Calculate exclusive duration and cost by subtracting child values from the total
    if (!_.isUndefined(node[Property.ACTUAL_TOTAL_TIME])) {
      // since time is reported for an invidual loop, actual duration must be adjusted by number of loops
      // number of workers is also taken into account
      const workers = (node[Property.WORKERS_LAUNCHED_BY_GATHER] || 0) + 1
      const totalTimeRevised =
        ((node[Property.ACTUAL_TOTAL_TIME] as number) *
          (node[Property.ACTUAL_LOOPS] as number)) /
        workers
      node[Property.ACTUAL_STARTUP_TIME_REVISED] =
        ((node[Property.ACTUAL_STARTUP_TIME] as number) *
          (node[Property.ACTUAL_LOOPS] as number)) /
        workers
      node[Property.ACTUAL_TOTAL_TIME_REVISED] = totalTimeRevised

      const duration = totalTimeRevised - this.childrenDuration(node, 0)
      node[Property.EXCLUSIVE_DURATION] = duration > 0 ? duration : 0
    }

    if (!_.isUndefined(node[Property.TOTAL_COST])) {
      node[Property.EXCLUSIVE_COST] = node[Property.TOTAL_COST]
    }

    _.each(node[Property.PLANS], (subPlan) => {
      if (subPlan[Property.TOTAL_COST]) {
        node[Property.EXCLUSIVE_COST] =
          (node[Property.EXCLUSIVE_COST] as number) -
          (subPlan[Property.TOTAL_COST] as number)
      }
    })

    if ((node[Property.EXCLUSIVE_COST] as number) < 0) {
      node[Property.EXCLUSIVE_COST] = 0
    }

    _.each(
      [
        "ACTUAL_ROWS",
        "PLAN_ROWS",
        "ROWS_REMOVED_BY_FILTER",
        "ROWS_REMOVED_BY_JOIN_FILTER",
        "ROWS_REMOVED_BY_INDEX_RECHECK",
      ],
      (prop: keyof typeof Property) => {
        if (!_.isUndefined(node[Property[prop]])) {
          const revisedProp = (prop + "_REVISED") as keyof typeof Property
          const loops = node[Property.ACTUAL_LOOPS] || 1
          const revised = <number>node[Property[prop]] * loops
          node[Property[revisedProp] as unknown as keyof typeof Node] = revised
        }
      },
    )
  }

  public fixCteScansDuration(plan: IPlan) {
    // No need for fix if plan is not analyzed
    if (!plan.isAnalyze) {
      return
    }

    // Iterate over the CTEs
    _.each(plan.ctes, (cte) => {
      // Time spent in the CTE itself
      const cteDuration = cte[Property.ACTUAL_TOTAL_TIME_REVISED] || 0

      // Find all nodes that are "CTE Scan" for the given CTE
      const cteScans = _.filter(
        this.flat,
        (node) =>
          `CTE ${node[Property.CTE_NAME]}` == cte[Property.SUBPLAN_NAME],
      )

      // Sum of exclusive time for the CTE Scans
      const sumScansDuration = _.sumBy(
        cteScans,
        (node) => node[Property.EXCLUSIVE_DURATION],
      )

      // Subtract exclusive time proportionally
      _.each(cteScans, (node) => {
        node[Property.EXCLUSIVE_DURATION] = Math.max(
          0,
          node[Property.EXCLUSIVE_DURATION] -
            (cteDuration * (node[Property.ACTUAL_TOTAL_TIME_REVISED] || 0)) /
              sumScansDuration,
        )
      })
    })
  }

  public fixCteScansIoAndBuffers(plan: IPlan) {
    /**
     * Subtract blocks and IO time from underlying CTE for CTE Scans nodes
     */

    // No need for fix if plan is not analyzed
    if (!plan.isAnalyze) {
      return
    }

    // Iterate over the CTEs
    _.each(plan.ctes, (cte) => {
      // Nodes that use this CTE data
      const cteScans = this.findCteScansByName(
        cte[Property.SUBPLAN_NAME] as string,
      )

      // No cte scan for this CTE, exit
      if (_.isEmpty(cteScans)) {
        return
      }

      const properties: Array<keyof typeof Property> = [
        "SHARED_HIT_BLOCKS",
        "SHARED_READ_BLOCKS",
        "SHARED_DIRTIED_BLOCKS",
        "SHARED_WRITTEN_BLOCKS",
        "TEMP_READ_BLOCKS",
        "TEMP_WRITTEN_BLOCKS",
        "LOCAL_HIT_BLOCKS",
        "LOCAL_READ_BLOCKS",
        "LOCAL_DIRTIED_BLOCKS",
        "LOCAL_WRITTEN_BLOCKS",
        "IO_READ_TIME",
        "IO_WRITE_TIME",
        "SHARED_IO_READ_TIME",
        "SHARED_IO_WRITE_TIME",
        "LOCAL_IO_READ_TIME",
        "LOCAL_IO_WRITE_TIME",
        "TEMP_IO_READ_TIME",
        "TEMP_IO_WRITE_TIME",
      ]
      _.each(properties, (p) => {
        // Value for the property for the CTE itself
        const cteValue = (cte[Property[p]] as number) || 0
        const exclusiveProp = Property[
          ("EXCLUSIVE_" + p) as keyof typeof Property
        ] as unknown as keyof typeof Node

        // Sum of exclusive values for the CTE Scans
        const sumScans = _.sumBy(
          cteScans,
          (node) => (node[exclusiveProp] as number) || 0,
        )
        if (!cteValue || !sumScans) {
          return
        }

        // Subtract the CTE value proportionally
        _.each(cteScans, (node) => {
          const value = node[exclusiveProp] as number
          if (!value) {
            return
          }
          node[exclusiveProp] = Number(
            Math.max(0, value - (cteValue * value) / sumScans).toFixed(3),
          )
        })
      })

      // Update the exclusive sums and speeds
      _.each(cteScans, (node) => {
        this.calculateIoTimingsAverage(node as unknown as IOBuffers)
      })
    })
  }

  private findCteScansByName(name: string): Node[] {
    // Find all nodes that are "CTE Scan" for the given CTE
    return _.filter(
      this.flat,
      (node) => `CTE ${node[Property.CTE_NAME]}` == name,
    )
  }

  public fixInitPlanUsageDuration(plan: IPlan) {
    // No need for fix if plan is not analyzed
    if (!plan.isAnalyze) {
      return
    }

    // Find all initPlans
    const initPlans = _.filter(
      this.flat,
      (node) => node[Property.PARENT_RELATIONSHIP] == "InitPlan",
    )

    _.each(initPlans, (subPlan) => {
      // Get the sub plan name
      // It can be either:
      //  - InitPlan 2 (returns $1) -> $1
      //  - InitPlan 2 -> InitPlan 2
      if (!subPlan[Property.SUBPLAN_NAME]) {
        return
      }
      const matches = /(InitPlan\s+[1-9]+)(?:\s+\(returns (\$[0-9]+)\))*/m.exec(
        subPlan[Property.SUBPLAN_NAME] as string,
      )
      if (!matches) {
        return
      }
      const name = matches[2] || matches[1]

      // Find all nodes that are using data from this InitPlan
      // There should be the name of the sub plan somewhere in the extra info
      _.each(
        _.filter(
          this.flat,
          (node) => node[Property.PARENT_RELATIONSHIP] != "InitPlan",
        ),
        (node) => {
          _.each(node, (value) => {
            if (typeof value != "string") {
              return
            }
            // Value for node property should contain sub plan name (with a number
            // matching exactly)
            // Never executed nodes (time == 0) are not taken into account
            const matches = new RegExp(
              `.*${name.replace(/[^a-zA-Z0-9]/g, "\\$&")}[0-9]?`,
            ).exec(value)
            if (matches && node[Property.EXCLUSIVE_DURATION]) {
              node[Property.EXCLUSIVE_DURATION] -=
                subPlan[Property.ACTUAL_TOTAL_TIME_REVISED] || 0
              // Stop iterating for this node
              return false
            }
          })
        },
      )
    })
  }

  // function to get the sum of actual durations of a a node children
  public childrenDuration(node: Node, duration: number) {
    _.each(node[Property.PLANS], (child) => {
      // Subtract sub plans duration from this node except for InitPlans
      // (ie. CTE)
      if (
        child[Property.PARENT_RELATIONSHIP] !== "InitPlan" ||
        (child[Property.PARENT_RELATIONSHIP] == "InitPlan" &&
          node[Property.NODE_TYPE] == "Result")
      ) {
        duration += child[Property.ACTUAL_TOTAL_TIME_REVISED] || 0 // Duration may not be set
      }
    })
    return duration
  }

  // figure out order of magnitude by which the planner mis-estimated how many rows would be
  // invloved in this node
  public calculatePlannerEstimate(node: Node) {
    if (
      node[Property.ACTUAL_ROWS] !== undefined &&
      node[Property.PLAN_ROWS] !== undefined
    ) {
      node[Property.PLANNER_ESTIMATE_FACTOR] =
        node[Property.ACTUAL_ROWS] / node[Property.PLAN_ROWS]
      node[Property.PLANNER_ESTIMATE_DIRECTION] = EstimateDirection.none

      if (node[Property.ACTUAL_ROWS] > node[Property.PLAN_ROWS]) {
        node[Property.PLANNER_ESTIMATE_DIRECTION] = EstimateDirection.under
      }
      if (node[Property.ACTUAL_ROWS] < node[Property.PLAN_ROWS]) {
        node[Property.PLANNER_ESTIMATE_DIRECTION] = EstimateDirection.over
        node[Property.PLANNER_ESTIMATE_FACTOR] =
          node[Property.PLAN_ROWS] / node[Property.ACTUAL_ROWS]
      }
    }
  }

  public cleanupSource(source: string) {
    // Remove frames around, handles |, ║,
    source = source.replace(/^(\||║|│)(.*)\1\r?\n/gm, "$2\n")
    // Remove frames at the end of line, handles |, ║,
    source = source.replace(/^(.*)(\||║|│)$\r?\n/gm, "$1\n")

    // Remove separator lines from various types of borders
    source = source.replace(/^\+-+\+\r?\n/gm, "")
    source = source.replace(/^(-|─|═)\1+\r?\n/gm, "")
    source = source.replace(/^(├|╟|╠|╞)(─|═)\2*(┤|╢|╣|╡)\r?\n/gm, "")

    // Remove more horizontal lines
    source = source.replace(/^\+-+\+\r?\n/gm, "")
    source = source.replace(/^└(─)+┘\r?\n/gm, "")
    source = source.replace(/^╚(═)+╝\r?\n/gm, "")
    source = source.replace(/^┌(─)+┐\r?\n/gm, "")
    source = source.replace(/^╔(═)+╗\r?\n/gm, "")

    // Remove quotes around lines, both ' and "
    source = source.replace(/^(["'])(.*)\1\r?/gm, "$2")

    // Remove "+" line continuations
    source = source.replace(/\s*\+\r?\n/g, "\n")

    // Remove "↵" line continuations
    source = source.replace(/↵\r?/gm, "\n")

    // Remove "query plan" header
    source = source.replace(/^\s*QUERY PLAN\s*\r?\n/m, "")

    // Remove rowcount
    // example: (8 rows)
    // Note: can be translated
    // example: (8 lignes)
    source = source.replace(/^\(\d+\s+[a-z]*s?\)(\r?\n|$)/gm, "\n")

    return source
  }

  public fromSource(source: string) {
    source = this.cleanupSource(source)

    try {
      const data = JSON.parse(source)
      return this.getPlanContent(data)
    } catch {
      if (/^(\s*)(\[|\{)\s*\n.*?\1(\]|\})\s*/gms.exec(source)) {
        return this.fromJson(source)
      }
      return this.fromText(source)
    }
  }

  public fromJson(source: string) {
    // We need to remove things before and/or after explain
    // To do this, first - split explain into lines...
    const sourceLines = source.split(/[\r\n]+/)

    // Now, find first line of explain, and cache it's prefix (some spaces ...)
    let prefix = ""
    let firstLineIndex = 0
    _.each(sourceLines, (l: string, index: number) => {
      const matches = /^(\s*)(\[|\{)\s*$/.exec(l)
      if (matches) {
        prefix = matches[1]
        firstLineIndex = index
        return false
      }
    })
    // now find last line
    let lastLineIndex = 0
    _.each(sourceLines, (l: string, index: number) => {
      const matches = new RegExp("^" + prefix + "(]|})s*$").exec(l)
      if (matches) {
        lastLineIndex = index
        return false
      }
    })

    const useSource: string = sourceLines
      .slice(firstLineIndex, lastLineIndex + 1)
      .join("\n")
      // Replace two double quotes (added by pgAdmin)
      .replace(/""/gm, '"')

    const data = JSON.parse(useSource)
    return this.getPlanContent(data)
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private getPlanContent(value: any): IPlanContent {
    if (Array.isArray(value)) {
      value = value[0]
    }
    if (!value.Plan) {
      throw new Error("Invalid plan")
    }
    return value
  }

  public splitIntoLines(text: string): string[] {
    // Splits source into lines, while fixing (well, trying to fix)
    // cases where input has been force-wrapped to some length.
    const out: string[] = []
    const lines = text.split(/\r?\n/)
    const countChar = (str: string, ch: RegExp) => (str.match(ch) || []).length
    const closingFirst = (str: string) => {
      const closingParIndex = str.indexOf(")")
      const openingParIndex = str.indexOf("(")
      return closingParIndex != -1 && closingParIndex < openingParIndex
    }

    const sameIndent = (line1: string, line2: string) => {
      return line1.search(/\S/) == line2.search(/\S/)
    }

    _.each(lines, (line: string) => {
      const previousLine = out[out.length - 1]
      if (
        previousLine &&
        countChar(previousLine, /\)/g) != countChar(previousLine, /\(/g)
      ) {
        // if number of opening/closing parenthesis doesn't match in the
        // previous line, this means the current line is the continuation of previous line
        out[out.length - 1] += line
      } else if (
        line.match(
          /^(?:Total\s+runtime|Planning(\s+time)?|Execution\s+time|Time|Filter|Output|JIT|Trigger|Settings|Serialization)/i,
        )
      ) {
        out.push(line)
      } else if (
        line.match(/^\S/) || // doesn't start with a blank space (allowed only for the first node)
        line.match(/^\s*\(/) || // first non-blank character is an opening parenthesis
        closingFirst(line) // closing parenthesis before opening one
      ) {
        if (0 < out.length) {
          out[out.length - 1] += line
        } else {
          out.push(line)
        }
      } else if (
        0 < out.length &&
        previousLine.match(/^.*,\s*$/) &&
        !sameIndent(previousLine, line) &&
        !line.match(/^\s*->/i)
      ) {
        // If previous line was an info line (Output, Sort Key, … with a list
        // of items separated by coma ",")
        // and current line is not same indent
        // (which would mean a new information line)
        out[out.length - 1] += line
      } else {
        out.push(line)
      }
    })
    return out
  }

  public fromText(text: string) {
    const lines = this.splitIntoLines(text)

    const root: IPlanContent = {} as IPlanContent
    type ElementAtDepth = [number, NodeElement | JitElement]
    // Array to keep reference to previous nodes with there depth
    const elementsAtDepth: ElementAtDepth[] = []

    const indentationRegex = /^\s*/
    const emptyLineRegex = /^s*$/
    const headerRegex = /^\\s*(QUERY|---|#).*$/

    const prefixPattern = "^(\\s*->\\s*|\\s*)"
    const partialPattern = "(Finalize|Simple|Partial)*"
    const typePattern = "([^\\r\\n\\t\\f\\v\\(]*?)"
    // tslint:disable-next-line:max-line-length
    const estimationPattern =
      "\\(cost=(\\d+\\.\\d+)\\.\\.(\\d+\\.\\d+)\\s+rows=(\\d+)\\s+width=(\\d+)\\)"
    const nonCapturingGroupOpen = "(?:"
    const nonCapturingGroupClose = ")"
    const openParenthesisPattern = "\\("
    const closeParenthesisPattern = "\\)"
    // tslint:disable-next-line:max-line-length
    const actualPattern =
      "(?:actual(?:\\stime=(\\d+\\.\\d+)\\.\\.(\\d+\\.\\d+))?\\srows=(\\d+(?:\\.\\d+)?)\\sloops=(\\d+)|(never\\s+executed))"
    const optionalGroup = "?"

    // tslint:disable-next-line:max-line-length
    const subRegex =
      /^(\s*)((?:Sub|Init)Plan)\s*(?:\d+\s*)?\s*(?:\(returns.*\)\s*)?$/gm

    const cteRegex = /^(\s*)CTE\s+(\S+)\s*$/g

    enum TriggerMatch {
      Name = 2,
      Time,
      Calls,
    }
    const triggerRegex =
      /^(\s*)Trigger\s+(.*):\s+time=(\d+\.\d+)\s+calls=(\d+)\s*$/

    enum WorkerMatch {
      Number = 2,
      ActualTimeFirst,
      ActualTimeLast,
      ActualRows,
      ActualLoops,
      NeverExecuted,
      Extra,
    }
    const workerRegex = new RegExp(
      "^(\\s*)Worker\\s+(\\d+):\\s+" +
        nonCapturingGroupOpen +
        actualPattern +
        nonCapturingGroupClose +
        optionalGroup +
        "(.*)" +
        "\\s*$",
    )

    const jitRegex = /^(\s*)JIT:\s*$/

    const planningRegex = /^(\s*)Planning:$/

    enum SerializationMatch {
      Time = 2,
      Output = 3,
    }
    const serializationRegex =
      /^(\s*)Serialization:\s+time=(\d+\.\d+) ms.*output=(\d+).*$/

    const extraRegex = /^(\s*)(\S.*\S)\s*$/

    enum NodeMatch {
      Prefix = 1,
      PartialMode,
      Type,
      EstimatedStartupCost1,
      EstimatedTotalCost1,
      EstimatedRows,
      EstimatedRowWidth,
      ActualTimeFirst1,
      ActualTimeLast1,
      ActualRows1,
      ActualLoops1,
      NeverExecuted,
      EstimatedStartupCost2,
      EstimatedTotalCost2,
      EstimatedRows2,
      EstimatedRowWidth2,
      ActualTimeFirst2,
      ActualTimeLast2,
      ActualRows2,
      ActualLoops2,
    }
    const nodeRegex = new RegExp(
      prefixPattern +
        partialPattern +
        "\\s*" +
        typePattern +
        "\\s*" +
        nonCapturingGroupOpen +
        (nonCapturingGroupOpen +
          estimationPattern +
          "\\s+" +
          openParenthesisPattern +
          actualPattern +
          closeParenthesisPattern +
          nonCapturingGroupClose) +
        "|" +
        nonCapturingGroupOpen +
        estimationPattern +
        nonCapturingGroupClose +
        "|" +
        nonCapturingGroupOpen +
        openParenthesisPattern +
        actualPattern +
        closeParenthesisPattern +
        nonCapturingGroupClose +
        nonCapturingGroupClose +
        "\\s*$",
      "m",
    )

    let workerAtDepth: [number, Worker] | undefined
    _.each(lines, (line: string) => {
      line = normalizeTextPlanLine(line)
      // Replace tabs with 4 spaces
      line = line.replace(/\t/gm, "    ")

      const match = line.match(indentationRegex)
      const depth = match ? match[0].length : 0
      if (workerAtDepth && depth <= workerAtDepth[0]) {
        workerAtDepth = undefined
      }
      // remove indentation
      line = line.replace(indentationRegex, "")

      const emptyLineMatches = emptyLineRegex.exec(line)
      const headerMatches = headerRegex.exec(line)
      const nodeMatches = nodeRegex.exec(line)
      const subMatches = subRegex.exec(line)

      const cteMatches = cteRegex.exec(line)
      const triggerMatches = triggerRegex.exec(line)
      const workerMatches = workerRegex.exec(line)
      const jitMatches = jitRegex.exec(line)
      const planningMatches = planningRegex.exec(line)
      const serializationMatches = serializationRegex.exec(line)

      const extraMatches = extraRegex.exec(line)

      if (emptyLineMatches || headerMatches) {
        return
      } else if (nodeMatches && !cteMatches && !subMatches) {
        //const prefix = nodeMatches[NodeMatch.Prefix]
        const neverExecuted = nodeMatches[NodeMatch.NeverExecuted]
        const newNode: Node = new Node(nodeMatches[NodeMatch.Type])
        if (
          (nodeMatches[NodeMatch.EstimatedStartupCost1] &&
            nodeMatches[NodeMatch.EstimatedTotalCost1]) ||
          (nodeMatches[NodeMatch.EstimatedStartupCost2] &&
            nodeMatches[NodeMatch.EstimatedTotalCost2])
        ) {
          newNode[Property.STARTUP_COST] = parseFloat(
            nodeMatches[NodeMatch.EstimatedStartupCost1] ||
              nodeMatches[NodeMatch.EstimatedStartupCost2],
          )
          newNode[Property.TOTAL_COST] = parseFloat(
            nodeMatches[NodeMatch.EstimatedTotalCost1] ||
              nodeMatches[NodeMatch.EstimatedTotalCost2],
          )
          newNode[Property.PLAN_ROWS] = parseInt(
            nodeMatches[NodeMatch.EstimatedRows] ||
              nodeMatches[NodeMatch.EstimatedRows2],
            0,
          )
          newNode[Property.PLAN_WIDTH] = parseInt(
            nodeMatches[NodeMatch.EstimatedRowWidth] ||
              nodeMatches[NodeMatch.EstimatedRowWidth2],
            0,
          )
        }
        if (
          (nodeMatches[NodeMatch.ActualTimeFirst1] &&
            nodeMatches[NodeMatch.ActualTimeLast1]) ||
          (nodeMatches[NodeMatch.ActualTimeFirst2] &&
            nodeMatches[NodeMatch.ActualTimeLast2])
        ) {
          newNode[Property.ACTUAL_STARTUP_TIME] = parseFloat(
            nodeMatches[NodeMatch.ActualTimeFirst1] ||
              nodeMatches[NodeMatch.ActualTimeFirst2],
          )
          newNode[Property.ACTUAL_TOTAL_TIME] = parseFloat(
            nodeMatches[NodeMatch.ActualTimeLast1] ||
              nodeMatches[NodeMatch.ActualTimeLast2],
          )
        }

        if (
          (nodeMatches[NodeMatch.ActualRows1] &&
            nodeMatches[NodeMatch.ActualLoops1]) ||
          (nodeMatches[NodeMatch.ActualRows2] &&
            nodeMatches[NodeMatch.ActualLoops2])
        ) {
          const actual_rows =
            nodeMatches[NodeMatch.ActualRows1] ||
            nodeMatches[NodeMatch.ActualRows2]
          if (actual_rows.indexOf(".") != -1) {
            newNode[Property.ACTUAL_ROWS_FRACTIONAL] = true
          }
          newNode[Property.ACTUAL_ROWS] = parseFloat(actual_rows)
          newNode[Property.ACTUAL_LOOPS] = parseInt(
            nodeMatches[NodeMatch.ActualLoops1] ||
              nodeMatches[NodeMatch.ActualLoops2],
            0,
          )
        }

        if (nodeMatches[NodeMatch.PartialMode]) {
          newNode[Property.PARTIAL_MODE] = nodeMatches[NodeMatch.PartialMode]
        }

        if (neverExecuted) {
          newNode[Property.ACTUAL_LOOPS] = 0
          newNode[Property.ACTUAL_ROWS] = 0
          newNode[Property.ACTUAL_TOTAL_TIME] = 0
          newNode[Property.ACTUAL_STARTUP_TIME] = 0
        }
        const element = {
          node: newNode,
          subelementType: "subnode",
        }

        if (0 === elementsAtDepth.length) {
          elementsAtDepth.push([depth, element])
          root.Plan = newNode
          return
        }

        // Remove elements from elementsAtDepth for deeper levels
        _.remove(elementsAtDepth, (e) => {
          return e[0] >= depth
        })

        // ! is for non-null assertion
        // Prevents the "Object is possibly 'undefined'" linting error
        const previousElement = _.last(elementsAtDepth)?.[1] as NodeElement

        if (!previousElement) {
          return
        }

        elementsAtDepth.push([depth, element])

        if (!previousElement.node[Property.PLANS]) {
          previousElement.node[Property.PLANS] = []
        }
        if (previousElement.subelementType === "initplan") {
          newNode[Property.PARENT_RELATIONSHIP] = "InitPlan"
          newNode[Property.SUBPLAN_NAME] = previousElement.name as string
        } else if (previousElement.subelementType === "subplan") {
          newNode[Property.PARENT_RELATIONSHIP] = "SubPlan"
          newNode[Property.SUBPLAN_NAME] = previousElement.name as string
        }
        previousElement.node.Plans?.push(newNode)
      } else if (subMatches) {
        //const prefix = subMatches[1]
        const type = subMatches[2]
        // Remove elements from elementsAtDepth for deeper levels
        _.remove(elementsAtDepth, (e) => e[0] >= depth)
        const previousElement = _.last(elementsAtDepth)?.[1]
        const element = {
          node: previousElement?.node as Node,
          subelementType: type.toLowerCase(),
          name: subMatches[0],
        }
        elementsAtDepth.push([depth, element])
      } else if (cteMatches) {
        //const prefix = cteMatches[1]
        const cteName = cteMatches[2]
        // Remove elements from elementsAtDepth for deeper levels
        _.remove(elementsAtDepth, (e) => e[0] >= depth)
        const previousElement = _.last(elementsAtDepth)?.[1]
        const element = {
          node: previousElement?.node as Node,
          subelementType: "initplan",
          name: "CTE " + cteName,
        }
        elementsAtDepth.push([depth, element])
      } else if (workerMatches) {
        //const prefix = workerMatches[1]
        const workerNumber = parseInt(workerMatches[WorkerMatch.Number], 0)
        const previousElement = _.last(elementsAtDepth)?.[1] as NodeElement
        if (!previousElement) {
          return
        }
        if (!previousElement.node[Property.WORKERS]) {
          previousElement.node[Property.WORKERS] = [] as Worker[]
        }
        let worker = this.getWorker(previousElement.node, workerNumber)
        if (!worker) {
          worker = { [Property.WORKER_NUMBER]: workerNumber }
          previousElement.node[Property.WORKERS]?.push(worker)
        }
        workerAtDepth = [depth, worker]
        if (
          workerMatches[WorkerMatch.ActualTimeFirst] &&
          workerMatches[WorkerMatch.ActualTimeLast]
        ) {
          worker[Property.ACTUAL_STARTUP_TIME] = parseFloat(
            workerMatches[WorkerMatch.ActualTimeFirst],
          )
          worker[Property.ACTUAL_TOTAL_TIME] = parseFloat(
            workerMatches[WorkerMatch.ActualTimeLast],
          )
          worker[Property.ACTUAL_ROWS] = parseInt(
            workerMatches[WorkerMatch.ActualRows],
            0,
          )
          worker[Property.ACTUAL_LOOPS] = parseInt(
            workerMatches[WorkerMatch.ActualLoops],
            0,
          )
        }

        if (this.parseSort(workerMatches[WorkerMatch.Extra], worker)) {
          return
        }

        if (
          this.parseHashAggBatches(workerMatches[WorkerMatch.Extra], worker)
        ) {
          return
        }

        // extra info
        const info = workerMatches[WorkerMatch.Extra]
          .split(/: (.+)/)
          .filter((x) => x)
        if (workerMatches[WorkerMatch.Extra]) {
          if (!info[1]) {
            return
          }
          const property = _.startCase(info[0])
          worker[property] = info[1]
        }
      } else if (triggerMatches) {
        // Remove elements from elementsAtDepth for deeper levels
        _.remove(elementsAtDepth, (e) => e[0] >= depth)
        root.Triggers = root.Triggers || []
        root.Triggers.push({
          "Trigger Name": triggerMatches[TriggerMatch.Name],
          Time: this.parseTime(triggerMatches[TriggerMatch.Time]),
          Calls: triggerMatches[TriggerMatch.Calls],
        })
      } else if (jitMatches) {
        let element
        if (elementsAtDepth.length === 0) {
          root.JIT = {} as JIT
          element = {
            node: root.JIT,
          }
          elementsAtDepth.push([1, element])
        } else {
          const lastElement = _.last(elementsAtDepth)?.[1] as NodeElement
          if (!lastElement) {
            return
          }
          if (_.last(lastElement.node?.[Property.WORKERS])) {
            const worker: Worker = _.last(
              lastElement.node?.[Property.WORKERS],
            ) as Worker
            worker.JIT = {} as JIT
            element = {
              node: worker.JIT,
            }
            elementsAtDepth.push([depth, element])
          }
        }
      } else if (planningMatches) {
        root.Planning = {} as IPlanning
        const element = {
          node: root.Planning,
        }
        elementsAtDepth.push([1, element])
      } else if (serializationMatches) {
        root.Serialization = {
          Time: parseFloat(serializationMatches[SerializationMatch.Time]),
          "Output Volume": parseInt(
            serializationMatches[SerializationMatch.Output],
          ),
        } as ISerialization
        const element = {
          node: root.Serialization,
        }
        elementsAtDepth.push([1, element])
      } else if (extraMatches) {
        //const prefix = extraMatches[1]

        // Remove elements from elementsAtDepth for deeper levels
        // Depth == 1 is a special case here. Global info (for example
        // execution|planning time) have a depth of 1 but shouldn't be removed
        // in case first node was at depth 0.
        _.remove(elementsAtDepth, (e) => e[0] >= depth || depth == 1)

        let element
        if (elementsAtDepth.length === 0) {
          element = root
        } else {
          element = _.last(elementsAtDepth)?.[1].node as Node
        }

        // if no node have been found yet and a 'Query Text' has been found
        // there the line is the part of the query
        if (!element.Plan && element["Query Text"]) {
          element["Query Text"] += "\n" + line
          return
        }

        const info = extraMatches[2].split(/: (.+)/).filter((x) => x)
        if (!info[1]) {
          return
        }

        if (!element) {
          return
        }

        if (this.parseSort(extraMatches[2], element as Node)) {
          return
        }

        if (this.parseGroupHashSortKey(extraMatches[2], element as Node)) {
          return
        }

        if (this.parseBuffers(extraMatches[2], element as Node)) {
          return
        }

        if (this.parseBuckets(extraMatches[2], element as Node)) {
          return
        }

        if (this.parsePlannedPartitions(extraMatches[2], element as Node)) {
          return
        }

        if (
          this.parseHashAggBatches(
            extraMatches[2],
            workerAtDepth ? workerAtDepth[1] : (element as Node),
          )
        ) {
          return
        }

        if (this.parseWAL(extraMatches[2], element as Node)) {
          return
        }

        if (this.parseIOTimings(extraMatches[2], element as Node)) {
          return
        }

        if (this.parseOptions(extraMatches[2], element as Node)) {
          return
        }

        if (this.parseTiming(extraMatches[2], element as Node)) {
          return
        }

        if (this.parseSettings(extraMatches[2], element as Node)) {
          return
        }

        if (this.parseSortGroups(extraMatches[2], element as Node)) {
          return
        }

        if (this.parseSortKey(extraMatches[2], element as Node)) {
          return
        }

        if (this.parseDisabled(extraMatches[2], element as Node)) {
          return
        }

        if (this.parseSingleCopy(extraMatches[2], element as Node)) {
          return
        }

        if (
          this.parseMemory(extraMatches[2], element as unknown as IPlanning)
        ) {
          return
        }

        if (this.parseCache(extraMatches[2], element as Node)) {
          return
        }

        if (this.parseCacheEstimates(extraMatches[2], element as Node)) {
          return
        }

        // remove the " ms" unit in case of time
        let value: string | number = info[1].replace(/(\s*ms)$/, "")
        // try to convert to number
        if (parseFloat(value)) {
          value = parseFloat(value)
        }

        let property = info[0]
        if (
          property.indexOf(" runtime") !== -1 ||
          property.indexOf(" time") !== -1
        ) {
          property = _.startCase(property)
        }
        element[property] = value
      }
    })
    if (root == null || !root.Plan) {
      throw new Error("Unable to parse plan")
    }
    this.setParentRelationship(root.Plan, null, 0)
    return root
  }

  private parseSortKey(text: string, el: Node): boolean {
    const sortRegex = /^\s*((?:Sort|Presorted) Key):\s+(.*)/g
    const sortMatches = sortRegex.exec(text)
    if (sortMatches) {
      el[sortMatches[1]] = _.map(splitBalanced(sortMatches[2], ","), _.trim)
      return true
    }
    return false
  }

  private parseSort(text: string, el: Node | Worker): boolean {
    enum SortMatch {
      Method = 2,
      SpaceType,
      SpaceUsed,
    }
    const sortRegex =
      /^(\s*)Sort Method:\s+(.*)\s+(Memory|Disk):\s+(?:(\S*)kB)\s*$/g
    const sortMatches = sortRegex.exec(text)
    if (sortMatches) {
      el[Property.SORT_METHOD] = sortMatches[SortMatch.Method].trim()
      el[Property.SORT_SPACE_USED] = sortMatches[SortMatch.SpaceUsed]
      el[Property.SORT_SPACE_TYPE] = sortMatches[SortMatch.SpaceType]
      return true
    }
    return false
  }

  private parseBuffers(text: string, el: Node): boolean {
    /*
     * Groups
     */
    const buffersRegex = /Buffers:\s+(.*)\s*$/g
    const buffersMatches = buffersRegex.exec(text)

    /*
     * Groups:
     * 1: type
     * 2: info
     */
    if (buffersMatches) {
      _.each(buffersMatches[1].split(/,\s+/), (infos) => {
        const bufferInfoRegex = /(shared|temp|local)\s+(.*)$/g
        const m = bufferInfoRegex.exec(infos)
        if (m) {
          const type = m[1]
          // Initiate with default value
          _.each(["hit", "read", "written", "dirtied"], (method) => {
            el[_.map([type, method, "blocks"], _.capitalize).join(" ")] = 0
          })
          _.each(m[2].split(/\s+/), (buffer) => {
            this.parseBuffer(buffer, type, el)
          })
        }
      })
      return true
    }
    return false
  }

  private parseBuffer(text: string, type: string, el: Node): void {
    const s = text.split(/=/)
    const method = s[0]
    const value = parseInt(s[1], 0)
    el[_.map([type, method, "blocks"], _.capitalize).join(" ")] = value
  }

  private parseBuckets(text: string, el: Node): boolean {
    enum BucketsMatch {
      Buckets = 1,
      OriginalBuckets,
      Batches,
      OriginalBatches,
      MemoryUsage,
    }

    const bucketsRegex =
      /Buckets:\s+([0-9]*)(?:\s*\(originally\s+([0-9]*)\))*\s+Batches:\s+([0-9]*)(?:\s*\(originally\s+([0-9]*)\))*\s+Memory Usage:\s+([0-9]*)kB\s*$/g
    const bucketsMatches = bucketsRegex.exec(text)

    if (bucketsMatches) {
      el[Property.HASH_BUCKETS] = parseInt(
        bucketsMatches[BucketsMatch.Buckets],
        0,
      )
      el[Property.HASH_BATCHES] = parseInt(
        bucketsMatches[BucketsMatch.Batches],
        0,
      )
      el[Property.ORIGINAL_HASH_BUCKETS] =
        parseInt(bucketsMatches[BucketsMatch.OriginalBuckets], 0) ||
        el[Property.HASH_BUCKETS]
      el[Property.ORIGINAL_HASH_BATCHES] =
        parseInt(bucketsMatches[BucketsMatch.OriginalBatches], 0) ||
        el[Property.HASH_BATCHES]
      el[Property.PEAK_MEMORY_USAGE] = parseInt(
        bucketsMatches[BucketsMatch.MemoryUsage],
        0,
      )
      return true
    }
    return false
  }

  private parsePlannedPartitions(text: string, el: Node): boolean {
    enum PlannedPartitionsMatch {
      Partitions = 1,
      Batches,
      MemoryUsage,
      DiskUsage,
    }

    const plannedPartitionsRegex =
      /Planned Partitions:\s+([0-9]*)(?:\s+Batches:\s+([0-9]*))*(?:\s+Memory Usage:\s+([0-9]*)kB)*(?:\s*Disk Usage:\s+([0-9]*)kB)*\s*$/g
    const plannedPartitionsMatches = plannedPartitionsRegex.exec(text)

    if (plannedPartitionsMatches) {
      el[Property.PLANNED_PARTITIONS] = parseInt(
        plannedPartitionsMatches[PlannedPartitionsMatch.Partitions],
        0,
      )
      const batches = plannedPartitionsMatches[PlannedPartitionsMatch.Batches]
      if (batches) {
        el[Property.HASHAGG_BATCHES] = parseInt(batches, 0)
      }
      const memoryUsage =
        plannedPartitionsMatches[PlannedPartitionsMatch.MemoryUsage]
      if (memoryUsage) {
        el[Property.PEAK_MEMORY_USAGE] = parseInt(memoryUsage)
      }
      const diskUsage =
        plannedPartitionsMatches[PlannedPartitionsMatch.DiskUsage]
      if (diskUsage) {
        el[Property.DISK_USAGE] = parseInt(diskUsage)
      }
      return true
    }
    return false
  }

  private parseHashAggBatches(text: string, el: Node | Worker): boolean {
    const matches =
      /^\s*Batches:\s+(\d+)\s+Memory Usage:\s+(\d+)kB(?:\s+Disk Usage:\s+(\d+)kB)?\s*$/.exec(
        text,
      )
    if (!matches) {
      return false
    }
    el[Property.HASHAGG_BATCHES] = parseInt(matches[1])
    el[Property.PEAK_MEMORY_USAGE] = parseInt(matches[2])
    if (matches[3]) {
      el[Property.DISK_USAGE] = parseInt(matches[3])
    }
    return true
  }

  private getWorker(node: Node, workerNumber: number): Worker | undefined {
    return _.find(node[Property.WORKERS], (worker) => {
      return worker[Property.WORKER_NUMBER] === workerNumber
    })
  }

  private parseWAL(text: string, el: Node): boolean {
    const WALRegex = /WAL:\s+(.*)\s*$/g
    const WALMatches = WALRegex.exec(text)

    if (WALMatches) {
      // Initiate with default value
      _.each(["Records", "Bytes", "FPI"], (type) => {
        el["WAL " + type] = 0
      })
      _.each(WALMatches[1].split(/\s+/), (t) => {
        const s = t.split(/=/)
        const type = s[0]
        const value = parseInt(s[1], 0)
        let typeCaps
        switch (type) {
          case "fpi":
            typeCaps = "FPI"
            break
          default:
            typeCaps = _.capitalize(type)
        }
        el["WAL " + typeCaps] = value
      })
      return true
    }

    return false
  }

  private parseIOTimings(text: string, el: Node): boolean {
    /*
     * Groups
     */
    const iotimingsRegex = /I\/O Timings:\s+(.*)\s*$/g
    const iotimingsMatches = iotimingsRegex.exec(text)

    if (!iotimingsMatches) {
      return false
    }

    const scopeRegex =
      /\b(shared\/local|shared|local|temp)((?:\s+(?:read|write)=\d+(?:\.\d+)?)+)/g
    const operationRegex = /(read|write)=(\d+(?:\.\d+)?)/g

    const results = []
    let scopeMatch
    let operationMatch

    // 1. Handle scoped timings like "local read=10 write=20"
    while ((scopeMatch = scopeRegex.exec(text)) !== null) {
      const scope = scopeMatch[1]
      const operationsString = scopeMatch[2]

      const entry = { scope, read: 0, write: 0 }

      while (
        (operationMatch = operationRegex.exec(operationsString)) !== null
      ) {
        entry[operationMatch[1] as "read" | "write"] = parseFloat(
          operationMatch[2],
        )
      }

      results.push(entry)
    }

    // 2. Handle unscoped timings like "read=0.011" outside of scoped blocks
    const rest = text.replace(scopeRegex, "")
    const unscoped = { scope: undefined, read: 0, write: 0 }
    let found = false

    while ((operationMatch = operationRegex.exec(rest)) !== null) {
      unscoped[operationMatch[1] as "read" | "write"] = parseFloat(
        operationMatch[2],
      )
      found = true
    }

    if (found) {
      results.push(unscoped)
    }

    const scopeIsDetailed = _.some(results, (result) => {
      return result.scope == "shared" || result.scope == "local"
    })

    const scopeIsPartiallyDetailed = _.some(results, (result) => {
      return result.scope == "shared/local"
    })

    // Initiate with default value
    if (scopeIsDetailed) {
      el[Property.SHARED_IO_READ_TIME] = 0
      el[Property.SHARED_IO_WRITE_TIME] = 0
      el[Property.LOCAL_IO_READ_TIME] = 0
      el[Property.LOCAL_IO_WRITE_TIME] = 0
    } else {
      el[Property.IO_READ_TIME] = 0
      el[Property.IO_WRITE_TIME] = 0
    }
    if (scopeIsPartiallyDetailed || scopeIsDetailed) {
      el[Property.TEMP_IO_READ_TIME] = 0
      el[Property.TEMP_IO_WRITE_TIME] = 0
    }

    results.forEach((result) => {
      ;["read", "write"].forEach((operation) => {
        let prop = `IO_${_.upperCase(operation)}_TIME` as keyof typeof Property

        if (result.scope && result.scope != "shared/local") {
          prop = (_.upperCase(result.scope) +
            "_" +
            prop) as keyof typeof Property
        }
        const property = Property[prop] as unknown as keyof typeof Node
        el[property] = result[operation as "read" | "write"]
      })
    })

    return true
  }

  private parseOptions(text: string, el: Node): boolean {
    // Parses an options block in JIT block
    // eg. Options: Inlining false, Optimization false, Expressions true, Deforming true

    /*
     * Groups
     */
    const optionsRegex = /^(\s*)Options:\s+(.*)$/g
    const optionsMatches = optionsRegex.exec(text)

    if (optionsMatches) {
      el.Options = {}
      const options = optionsMatches[2].split(/\s*,\s*/)
      let matches
      _.each(options, (option) => {
        const reg = /^(\S*)\s+(.*)$/g
        matches = reg.exec(option)
        if (matches && el.Options) {
          el.Options[matches[1]] = JSON.parse(matches[2])
        }
      })
      return true
    }
    return false
  }

  private parseTiming(text: string, el: Node): boolean {
    // Parses a timing block in JIT block
    // eg. Timing: Generation 0.340 ms, Inlining 0.000 ms, Optimization 0.168 ms, Emission 1.907 ms, Total 2.414 ms

    /*
     * Groups
     */
    const timingRegex = /^(\s*)Timing:\s+(.*)$/g
    const timingMatches = timingRegex.exec(text)

    if (timingMatches) {
      el.Timing = {}
      const timings = timingMatches[2].split(/\s*,\s*/)
      let matches
      _.each(timings, (option) => {
        const reg = /^(\S*)\s+(.*)$/g
        matches = reg.exec(option)
        if (matches && el.Timing) {
          el.Timing[matches[1]] = this.parseTime(matches[2])
        }
      })
      return true
    }
    return false
  }

  private parseTime(text: string): number {
    return parseFloat(text.replace(/(\s*ms)$/, ""))
  }

  private parseSettings(text: string, el: Node): boolean {
    // Parses a settings block
    // eg. Settings: constraint_exclusion = 'on', effective_cache_size = '30GB'

    const settingsRegex = /^(\s*)Settings:\s*(.*)$/g
    const settingsMatches = settingsRegex.exec(text)

    if (settingsMatches) {
      el.Settings = {}
      const settings = splitBalanced(settingsMatches[2], ",")
      let matches
      _.each(settings, (option) => {
        const reg = /^(\S*)\s+=\s+(.*)$/g
        matches = reg.exec(_.trim(option))
        if (matches && el.Settings) {
          el.Settings[matches[1]] = matches[2].replace(/'/g, "")
        }
      })
      return true
    }
    return false
  }

  private parseSortGroups(text: string, el: Node): boolean {
    // Parses a Full-sort Groups block
    // eg. Full-sort Groups: 312500  Sort Method: quicksort  Average Memory: 26kB  Peak Memory: 26kB
    const sortGroupsRegex =
      /^\s*(Full-sort|Pre-sorted) Groups:\s+([0-9]*)\s+Sort Method[s]*:\s+(.*)\s+Average Memory:\s+(\S*)kB\s+Peak Memory:\s+(\S*)kB.*$/g
    const matches = sortGroupsRegex.exec(text)

    if (matches) {
      const groups: SortGroups = {
        [Property.GROUP_COUNT]: parseInt(matches[2], 0),
        [Property.SORT_METHODS_USED]: _.map(matches[3].split(","), _.trim),
        [Property.SORT_SPACE_MEMORY]: {
          [Property.AVERAGE_SORT_SPACE_USED]: parseInt(matches[4], 0),
          [Property.PEAK_SORT_SPACE_USED]: parseInt(matches[5], 0),
        },
      }

      if (matches[1] === "Full-sort") {
        el[Property.FULL_SORT_GROUPS] = groups
      } else if (matches[1] === "Pre-sorted") {
        el[Property.PRE_SORTED_GROUPS] = groups
      } else {
        throw new Error("Unsupported sort groups method")
      }
      return true
    }
    return false
  }

  private parseDisabled(text: string, el: Node): boolean {
    // Parse Disabled value into boolean
    const booleanRegex = /^\s*(Disabled)\s*:\s*(true)$/
    const matches = booleanRegex.test(text)

    if (matches) {
      el[Property.DISABLED] = true
      return true
    }
    return false
  }

  private parseSingleCopy(text: string, el: Node): boolean {
    // Parse Single Copy value (Gather nodes) into boolean
    const booleanRegex = /^\s*(Single Copy)\s*:\s*(true|false)\s*$/
    const matches = booleanRegex.exec(text)

    if (matches) {
      el[Property.SINGLE_COPY] = matches[2] === "true"
      return true
    }
    return false
  }

  private parseCache(text: string, el: Node): boolean {
    // Parses a cache block (usually for a Memoize node)
    // eg. Hits: 998  Misses: 2  Evictions: 0  Overflows: 0  Memory Usage: 1kB
    enum CacheMatch {
      Hits = 2,
      Misses,
      Evictions,
      Overflows,
      MemoryUsage,
    }
    const cacheRegex =
      /^(\s*)Hits:\s+(\d+)\s+Misses:\s+(\d+)\s+Evictions:\s+(\d+)\s+Overflows:\s+(\d+)\s+Memory Usage:\s+(\d+)kB\s*$/
    const cacheMatches = cacheRegex.exec(text)

    if (cacheMatches) {
      el[Property.CACHE_HITS] = parseInt(cacheMatches[CacheMatch.Hits], 0)
      el[Property.CACHE_MISSES] = parseInt(cacheMatches[CacheMatch.Misses], 0)
      el[Property.CACHE_EVICTIONS] = parseInt(
        cacheMatches[CacheMatch.Evictions],
        0,
      )
      el[Property.CACHE_OVERFLOWS] = parseInt(
        cacheMatches[CacheMatch.Overflows],
        0,
      )
      el[Property.PEAK_MEMORY_USAGE] = parseInt(
        cacheMatches[CacheMatch.MemoryUsage],
        0,
      )
      return true
    }
    return false
  }

  private parseCacheEstimates(text: string, el: Node): boolean {
    // Parses the planner estimates of a Memoize node (PG19+)
    // eg. Estimates: capacity=2 distinct keys=2 lookups=1000 hit percent=99.80%
    enum EstimatesMatch {
      Capacity = 2,
      DistinctKeys,
      Lookups,
      HitPercent,
    }
    const estimatesRegex =
      /^(\s*)Estimates:\s+capacity=(\d+)\s+distinct keys=(\d+)\s+lookups=(\d+)\s+hit percent=(\d+(?:\.\d+)?)%\s*$/
    const matches = estimatesRegex.exec(text)

    if (matches) {
      el[Property.ESTIMATED_CAPACITY] = parseInt(
        matches[EstimatesMatch.Capacity],
      )
      el[Property.ESTIMATED_DISTINCT_LOOKUP_KEYS] = parseInt(
        matches[EstimatesMatch.DistinctKeys],
      )
      el[Property.ESTIMATED_LOOKUPS] = parseInt(matches[EstimatesMatch.Lookups])
      el[Property.ESTIMATED_HIT_PERCENT] = parseFloat(
        matches[EstimatesMatch.HitPercent],
      )
      return true
    }
    return false
  }

  private parseMemory(text: string, el: IPlanning): boolean {
    // Parses a memory block (for example in Planning block)
    // eg. Memory: used=6kB  allocated=8kB
    enum MemoryMatch {
      Used = 2,
      Allocated = 3,
    }
    const memoryRegex = /^(\s*)Memory:\s+used=(\d+)kB.*allocated=(\d+)kB.*$/
    const memoryMatches = memoryRegex.exec(text)

    if (memoryMatches) {
      el[Property.MEMORY_USED] = parseInt(memoryMatches[MemoryMatch.Used], 0)
      el[Property.MEMORY_ALLOCATED] = parseInt(
        memoryMatches[MemoryMatch.Allocated],
        0,
      )
      return true
    }
    return false
  }

  private parseGroupHashSortKey(text: string, el: Node): boolean {
    // Parses a Group, Hash or Sort Key line, e.g.:
    //   Group Key: customer_id, status
    //   Hash Key: customer_id, status
    //   Sort Key: status
    // Possibly converted to Grouping Sets / Group Keys of multiple values

    const match = /^\s*(Group|Hash|Sort) Key:\s+(.*)$/.exec(text)
    if (!match) {
      return false
    }

    const [, keyType, rawValue] = match
    const values = rawValue === "()" ? [] : rawValue.split(/\s*,\s*/)

    switch (keyType) {
      case "Hash": {
        el[Property.GROUPING_SETS] = el[Property.GROUPING_SETS] || []
        el[Property.GROUPING_SETS].push({ [Property.HASH_KEYS]: [values] })
        return true
      }

      case "Sort": {
        // Only handle here when already inside a Grouping Sets block;
        // otherwise the simple case is handled elsewhere (parseSortKey).
        if (!el[Property.GROUPING_SETS]) {
          return false
        }
        el[Property.GROUPING_SETS].push({ [Property.SORT_KEY]: values })
        return true
      }

      case "Group": {
        const lastSet =
          el[Property.GROUPING_SETS] && _.last(el[Property.GROUPING_SETS])

        if (lastSet && Property.SORT_KEY in lastSet) {
          // Group Key attached to a Sort Key in the same Grouping Set
          lastSet[Property.GROUP_KEYS] = [values]
        } else if (lastSet && Property.HASH_KEYS in lastSet) {
          // Last set was Hash Keys: start a new Grouping Set
          el[Property.GROUPING_SETS]!.push({ [Property.GROUP_KEYS]: [values] })
        } else if (lastSet) {
          // Append to the current set's existing Group Keys
          lastSet[Property.GROUP_KEYS]?.push(values)
        } else if (el[Property.GROUP_KEY]) {
          // No Grouping Sets yet, but a Group Key already exists:
          // convert it into a Grouping Set holding both keys
          el[Property.GROUPING_SETS] = [
            {
              [Property.GROUP_KEYS]: [el[Property.GROUP_KEY], values],
            },
          ]
        } else {
          el[Property.GROUP_KEY] = values
        }
        return true
      }

      default:
        return false
    }
  }

  private calculateBuffersIOExclusives(node: Node) {
    // Caculate inclusive value for the current node for the given property
    const properties: Array<keyof typeof Property> = [
      "SHARED_HIT_BLOCKS",
      "SHARED_READ_BLOCKS",
      "SHARED_DIRTIED_BLOCKS",
      "SHARED_WRITTEN_BLOCKS",
      "TEMP_READ_BLOCKS",
      "TEMP_WRITTEN_BLOCKS",
      "LOCAL_HIT_BLOCKS",
      "LOCAL_READ_BLOCKS",
      "LOCAL_DIRTIED_BLOCKS",
      "LOCAL_WRITTEN_BLOCKS",
      "IO_READ_TIME",
      "IO_WRITE_TIME",
      "SHARED_IO_READ_TIME",
      "SHARED_IO_WRITE_TIME",
      "LOCAL_IO_READ_TIME",
      "LOCAL_IO_WRITE_TIME",
      "TEMP_IO_READ_TIME",
      "TEMP_IO_WRITE_TIME",
    ]
    _.each(properties, (p) => {
      const sum = Number(
        _.sumBy(
          // Don't take subplans into account (InitPlan)
          _.filter(
            node[Property.PLANS],
            (child: Node) => !child[Property.SUBPLAN_NAME],
          ),
          (child: Node) => {
            return (child[Property[p]] as number) || 0
          },
        ).toFixed(3),
      )
      const exclusivePropertyString = ("EXCLUSIVE_" +
        p) as keyof typeof Property
      const property = Property[
        exclusivePropertyString
      ] as unknown as keyof typeof Node
      node[property] = Number(((node[Property[p]] as number) - sum).toFixed(3))
    })
  }

  private calculateIoTimingsAverage(node: IOBuffers) {
    // The matrix to match I/O Timings with Buffers
    let scopesMatrix
    if (_.isUndefined(node[Property.TEMP_IO_READ_TIME])) {
      // pre Pg15
      scopesMatrix = {
        "": ["shared", "local", "temp"],
      }
    } else if (!_.isUndefined(node[Property.IO_READ_TIME])) {
      // pg15-16
      scopesMatrix = {
        "": ["shared", "local"],
        temp: ["temp"],
      }
    } else {
      // pg17+
      scopesMatrix = {
        shared: ["shared"],
        local: ["local"],
        temp: ["temp"],
      }
    }
    const operations = ["read", "write"]
    const buffersOperations = ["read", "written"]

    _.forEach(scopesMatrix, (buffersScopes, timingScope) => {
      operations.forEach((operation, index) => {
        ;["exclusive_", ""].forEach((prefix) => {
          const timeProp =
            `${prefix}${timingScope ? timingScope + "_" : ""}io_${operation}_time`.toUpperCase() as keyof typeof Property
          const speedProp =
            `${prefix}average_${timingScope ? timingScope + "_" : ""}io_${operation}_speed`.toUpperCase() as keyof typeof Property
          const time = node[Property[timeProp] as keyof IOBuffers] || 0
          const buffersOperation = buffersOperations[index]
          const buffers = _.sumBy(buffersScopes, (bufferScope) => {
            const bufferProp =
              `${prefix}${bufferScope}_${buffersOperation}_blocks`.toUpperCase() as keyof typeof Property
            return node[Property[bufferProp] as keyof IOBuffers] || 0
          })
          const buffersProp =
            `${prefix}${buffersOperation}_blocks`.toUpperCase() as keyof typeof Property
          node[Property[buffersProp] as keyof IOBuffers] = buffers
          if (time) {
            node[Property[speedProp] as keyof IOBuffers] = Number(
              (buffers / (time / 1000)).toFixed(3),
            )
          }
        })
      })
    })

    // We also compute sum and average speed for read / write timings for all scopes
    operations.forEach((operation, index) => {
      ;["exclusive_", ""].forEach((prefix) => {
        const sumTimeProp =
          `${prefix}sum_io_${operation}_time`.toUpperCase() as keyof typeof Property
        const speedProp =
          `${prefix}average_sum_io_${operation}_speed`.toUpperCase() as keyof typeof Property
        let time = 0
        let buffers = 0
        _.forEach(scopesMatrix, (buffersScopes, timingScope) => {
          const timeProp =
            `${prefix}${timingScope ? timingScope + "_" : ""}io_${operation}_time`.toUpperCase() as keyof typeof Property
          time += (node[Property[timeProp] as keyof IOBuffers] as number) || 0
          const buffersOperation = buffersOperations[index]
          buffers += _.sumBy(buffersScopes, (bufferScope) => {
            const bufferProp =
              `${prefix}${bufferScope}_${buffersOperation}_blocks`.toUpperCase() as keyof typeof Property
            return (
              (node[Property[bufferProp] as keyof IOBuffers] as number) || 0
            )
          })
        })
        node[Property[sumTimeProp] as keyof IOBuffers] = Number(time.toFixed(3))
        if (time) {
          node[Property[speedProp] as keyof IOBuffers] = Number(
            (buffers / (time / 1000)).toFixed(3),
          )
        }
      })
    })
  }

  private findOutputProperty(node: Node): boolean {
    // resursively look for an "Output" property
    const children = node.Plans
    if (!children) {
      return false
    }
    return _.some(children, (child) => {
      return _.has(child, Property.OUTPUT) || this.findOutputProperty(child)
    })
  }

  private convertNodeType(node: Node): void {
    if (node[Property.NODE_TYPE] == "ModifyTable") {
      node[Property.NODE_TYPE] = node[Property.OPERATION] as string
    }
  }
}
