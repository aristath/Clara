export type ColumnType = "TEXT" | "INTEGER" | "REAL" | "BLOB"

export interface ColumnDefinition {
	name: string
	type: ColumnType
	notNull?: boolean
	default?: string
}

export interface TableDefinition {
	name: string
	columns: ColumnDefinition[]
	primaryKey?: string[]
}

export interface DatabaseDefinition {
	id: string
	name: string
	description?: string
	tables: TableDefinition[]
	createdAt: string
	updatedAt: string
}
