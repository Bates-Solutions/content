output "table_name" {
  description = "The table's name, for the store's tableName."
  value       = aws_dynamodb_table.this.name
}

output "table_arn" {
  description = "The table's ARN."
  value       = aws_dynamodb_table.this.arn
}

output "index_arn" {
  description = "The ARN of the store's index."
  value       = local.index_arn
}

output "key_names" {
  description = "The names, shaped as content-dynamodb's keyNames option."
  value       = var.key_names
}

output "reader_policy_json" {
  description = "For a process that only reads: a site rendering pages and following redirects."
  value       = jsonencode({ Version = "2012-10-17", Statement = local.reader_statements })
}

output "editor_policy_json" {
  description = "For a process that writes: the admin API."
  value       = jsonencode({ Version = "2012-10-17", Statement = local.editor_statements })
}

output "publish_runner_policy_json" {
  description = "For the scheduled publish runner."
  value       = jsonencode({ Version = "2012-10-17", Statement = local.publish_runner_statements })
}

output "redirect_lookup_policy_json" {
  description = "For the redirect lookup."
  value       = jsonencode({ Version = "2012-10-17", Statement = local.redirect_lookup_statements })
}
