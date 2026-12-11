<!--- A tag-based interface. --->
<cfinterface extends="IBase, IOther" hint="An interface in tags">
	<cffunction name="getOne" access="public" returntype="any">
		<cfargument name="id" required="true">
	</cffunction>
	<cffunction name="getTwo" returntype="">
	</cffunction>
</cfinterface>
